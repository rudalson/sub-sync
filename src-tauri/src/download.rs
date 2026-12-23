use crate::{
    backend::{self, Backend, ChildRegistration, Shared},
    files,
    project::VideoInfo,
    ytdlp,
};
use serde::Serialize;
use serde_json::Value;
use std::{
    collections::VecDeque,
    fs::{self, File},
    io::{self, BufRead, BufReader, Read},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{atomic::Ordering, Arc},
    thread,
};

/// The downloaded video and what its page says about it; the info goes into the project, not a file.
#[derive(Clone, Debug, Serialize)]
pub struct ImportedVideo {
    pub path: String,
    pub info: Option<VideoInfo>,
}

#[derive(Clone, Debug, Serialize)]
pub struct ImportProgress {
    pub label: String,
    pub progress: Option<f64>,
}

pub fn validate_url(value: &str) -> Result<String, String> {
    let value = value.trim();
    let url = tauri::Url::parse(value).map_err(|_| "올바른 영상 URL을 입력해 주세요.")?;
    if !["http", "https"].contains(&url.scheme())
        || url.host_str().is_none()
        || value.chars().any(char::is_whitespace)
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err("http:// 또는 https://로 시작하는 영상 URL을 입력해 주세요.".into());
    }
    Ok(url.into())
}

fn configure(command: &mut Command, state: &Backend, url: &str, target: &Path) {
    command
        .args([
            "--ignore-config", "--no-plugin-dirs", "--no-playlist", "--playlist-items", "1",
            "--no-overwrites", "--windows-filenames", "--trim-filenames", "180",
            "--no-colors", "--newline", "--quiet", "--progress", "--progress-delta", "0.2",
            "--socket-timeout", "20", "--retries", "3", "--fragment-retries", "3",
            "--no-simulate", "--js-runtimes", "node", "--format", "bv*+ba/b",
            // Resolution and frame rate decide first, so the sharpest stream wins; codec only breaks
            // ties (H.264/AAC where offered at the same size, SDR over HDR). With the codec first, a
            // 360p stream that already carries AAC outranked every separate 1080p-4K video stream.
            // The merge is always MP4: yt-dlp would pick MKV for VP9, which the editor cannot play
            // and would copy into a proxy, while ffmpeg muxes VP9/AV1 with AAC/Opus into MP4 cleanly
            // and the editor plays that file as it is (backend::open_media).
            "--format-sort", "res,fps,hdr:sdr,vcodec:h264,acodec:aac", "--merge-output-format", "mp4",
            "--break-match-filters", "!is_live",
            "--output", "%(title).140s [%(id)s].%(ext)s",
            "--progress-template",
            r#"download:sub-sync:{"type":"progress","downloaded":%(progress.downloaded_bytes)j,"total":%(progress.total_bytes,progress.total_bytes_estimate)j,"status":%(progress.status)j}"#,
            "--progress-template", r#"postprocess:sub-sync:{"type":"processing"}"#,
            "--print", r#"after_move:sub-sync:{"type":"done","path":%(filepath)j,"id":%(id)j}"#,
            // Separate from "done", so a field yt-dlp cannot fill never costs the downloaded path.
            "--print", r#"after_move:sub-sync-info:%(.{title,channel,description,tags,chapters})j"#,
        ])
        .arg("--paths")
        .arg(format!("home:{}", target.display()));
    let ffmpeg = state.tool("ffmpeg");
    if ffmpeg.is_file() {
        command.arg("--ffmpeg-location").arg(ffmpeg);
    }
    command
        .arg("--")
        .arg(url)
        .env("PYTHONUTF8", "1")
        .env("PYTHONIOENCODING", "utf-8")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
}

/// How yt-dlp is started.
pub(crate) enum Launcher {
    /// A yt-dlp program; when it is not found, the Python environment's `yt_dlp` module.
    Program(PathBuf),
    /// The `yt_dlp` module of the app's own venv, which the app keeps up to date.
    Managed(PathBuf),
}

/// `SUB_SYNC_YT_DLP`, the bundled program, the app's venv, then whatever `yt-dlp` is on PATH.
/// The app's venv comes before PATH so the yt-dlp that runs is the one the app updates.
fn launcher(state: &Backend) -> Launcher {
    if let Some(path) = std::env::var_os("SUB_SYNC_YT_DLP") {
        return Launcher::Program(path.into());
    }
    let bundled = state.resource_dir.join("tools").join(if cfg!(windows) {
        "yt-dlp.exe"
    } else {
        "yt-dlp"
    });
    if bundled.is_file() {
        return Launcher::Program(bundled);
    }
    match backend::managed_python(state) {
        Some(python) => Launcher::Managed(python),
        None => Launcher::Program("yt-dlp".into()),
    }
}

impl Launcher {
    /// The Python whose yt-dlp the app may update, when updating is allowed.
    fn updatable<'a>(&'a self, state: &Backend) -> Option<&'a Path> {
        match self {
            Launcher::Managed(python) if state.auto_update_tools.load(Ordering::Relaxed) => {
                Some(python)
            }
            _ => None,
        }
    }
}

fn spawn(state: &Backend, launcher: &Launcher, url: &str, target: &Path) -> Result<Child, String> {
    let module = |python: &Path| {
        let mut command = backend::command(python);
        command.args(["-m", "yt_dlp"]);
        configure(&mut command, state, url, target);
        command
            .spawn()
            .map_err(|e| format!("영상 다운로드 도구를 실행할 수 없습니다: {e}"))
    };
    match launcher {
        Launcher::Managed(python) => module(python),
        Launcher::Program(executable) => {
            let mut command = backend::command(executable);
            configure(&mut command, state, url, target);
            match command.spawn() {
                Ok(child) => Ok(child),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    module(&backend::python(state)?)
                }
                Err(error) => Err(format!("영상 다운로드 도구를 실행할 수 없습니다: {error}")),
            }
        }
    }
}

/// Checks for a newer yt-dlp in the background when the app starts, so the first download
/// rarely has to wait for it.
pub fn refresh_in_background(state: Shared) {
    thread::spawn(move || {
        if let Some(python) = launcher(&state).updatable(&state) {
            ytdlp::update(&state, python, false, &|_| {});
        }
    });
}

#[derive(Default)]
struct Output {
    path: Option<PathBuf>,
    video_id: Option<String>,
    /// Title, channel, description, tags and chapters: hints for the English clean-up agent.
    info: Option<VideoInfo>,
    errors: VecDeque<String>,
}
impl Output {
    fn line(&mut self, line: &str, progress: &impl Fn(ImportProgress)) {
        if let Some(info) = line.strip_prefix("sub-sync-info:") {
            if let Some(info) = serde_json::from_str::<Value>(info)
                .ok()
                .and_then(|info| VideoInfo::from_ytdlp(&info))
            {
                self.info = Some(info);
            }
        } else if let Some(event) = line
            .strip_prefix("sub-sync:")
            .and_then(|text| serde_json::from_str::<Value>(text).ok())
        {
            match event["type"].as_str() {
                Some("done") => {
                    self.path = event["path"].as_str().map(PathBuf::from);
                    self.video_id = event["id"].as_str().map(str::to_owned);
                }
                Some("progress" | "processing") => {
                    let processing = event["type"] == "processing" || event["status"] == "finished";
                    let fraction = event["downloaded"]
                        .as_f64()
                        .zip(event["total"].as_f64())
                        .filter(|(_, total)| *total > 0.0)
                        .map(|(downloaded, total)| (downloaded / total).clamp(0.0, 1.0));
                    progress(ImportProgress {
                        label: if processing {
                            "영상 파일 준비 중"
                        } else {
                            "영상 다운로드 중"
                        }
                        .into(),
                        progress: if processing { None } else { fraction },
                    });
                }
                _ => {}
            }
        } else if !line.trim().is_empty() {
            self.errors.push_back(line.chars().take(1000).collect());
            if self.errors.len() > 8 {
                self.errors.pop_front();
            }
        }
    }
}
fn read_output(input: impl Read, progress: impl Fn(ImportProgress)) -> Output {
    let mut output = Output::default();
    for line in BufReader::new(input).lines().map_while(Result::ok) {
        output.line(&line, &progress);
    }
    output
}

fn same_contents(source: &Path, target: &Path) -> io::Result<bool> {
    let target_info = fs::symlink_metadata(target)?;
    if !target_info.is_file() || fs::metadata(source)?.len() != target_info.len() {
        return Ok(false);
    }
    let mut source = BufReader::with_capacity(64 * 1024, File::open(source)?);
    let mut target = BufReader::with_capacity(64 * 1024, File::open(target)?);
    loop {
        let a = source.fill_buf()?;
        let b = target.fill_buf()?;
        if a.is_empty() || b.is_empty() {
            return Ok(a.is_empty() && b.is_empty());
        }
        let count = a.len().min(b.len());
        if a[..count] != b[..count] {
            return Ok(false);
        }
        source.consume(count);
        target.consume(count);
    }
}

/// Remove only the ID appended by our download template; brackets in the actual title survive.
pub(crate) fn finalize_filename(path: &Path, video_id: Option<&str>) -> io::Result<PathBuf> {
    let title = path
        .file_stem()
        .and_then(|stem| stem.to_str())
        .and_then(|stem| video_id.and_then(|id| stem.strip_suffix(&format!(" [{id}]"))))
        .filter(|title| !title.is_empty());
    let (Some(title), Some(extension)) = (title, path.extension()) else {
        return Ok(path.to_path_buf());
    };
    for number in 1u64.. {
        let mut name = std::ffi::OsString::from(if number == 1 {
            title.to_owned()
        } else {
            format!("{title} ({number})")
        });
        name.push(".");
        name.push(extension);
        let target = path.with_file_name(name);
        match files::rename_no_replace(path, &target) {
            Ok(()) => return Ok(target),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists || target.exists() => {
                // Reimporting the same bytes reuses the completed file without rewriting it.
                if same_contents(path, &target)? {
                    fs::remove_file(path)?;
                    return Ok(target);
                }
            }
            Err(error) => return Err(error),
        }
    }
    Err(io::Error::other(
        "사용 가능한 영상 파일명을 찾을 수 없습니다.",
    ))
}

/// Why a download failed: the message for the user and what yt-dlp printed.
struct Failure {
    message: String,
    detail: String,
}
impl From<String> for Failure {
    fn from(message: String) -> Self {
        Self {
            message,
            detail: String::new(),
        }
    }
}
impl From<&str> for Failure {
    fn from(message: &str) -> Self {
        message.to_owned().into()
    }
}

type Progress = Arc<dyn Fn(ImportProgress) + Send + Sync>;

fn announce(progress: &Progress) -> impl Fn(String) + '_ {
    move |label| {
        progress(ImportProgress {
            label,
            progress: None,
        })
    }
}

pub fn import_video(
    state: Shared,
    url: &str,
    target: &Path,
    progress: impl Fn(ImportProgress) + Send + Sync + 'static,
) -> Result<ImportedVideo, String> {
    let launcher = launcher(&state);
    import_with(state, launcher, url, target, progress)
}

pub(crate) fn import_with(
    state: Shared,
    launcher: Launcher,
    url: &str,
    target: &Path,
    progress: impl Fn(ImportProgress) + Send + Sync + 'static,
) -> Result<ImportedVideo, String> {
    let url = validate_url(url)?;
    let target = target
        .canonicalize()
        .map_err(|_| "저장 폴더를 찾을 수 없습니다. 폴더를 다시 선택해 주세요.")?;
    if !target.is_dir() {
        return Err("영상을 저장할 폴더를 선택해 주세요.".into());
    }
    let (id, cancel) = backend::begin(&state.download)?;
    let progress: Progress = Arc::new(progress);
    let result = (|| {
        let updatable = launcher.updatable(&state);
        if let Some(python) = updatable {
            if let Some(update) = ytdlp::update(&state, python, false, &announce(&progress)) {
                if update.changed() {
                    announce(&progress)(format!(
                        "yt-dlp를 {}로 업데이트했습니다",
                        update.after.as_deref().unwrap_or_default()
                    ));
                }
            }
        }
        let cancelled = || cancel.load(Ordering::Relaxed) || state.shutdown.load(Ordering::Relaxed);
        if cancelled() {
            return Err("작업을 취소했습니다.".to_owned());
        }
        progress(ImportProgress {
            label: "영상 URL 확인 중".into(),
            progress: None,
        });
        let failure = match download(&state, &launcher, &url, &target, &cancel, &progress) {
            Ok(video) => return Ok(video),
            Err(failure) => failure,
        };
        let Some(python) =
            updatable.filter(|_| !cancelled() && ytdlp::needs_newer(&failure.detail))
        else {
            return Err(failure.message);
        };
        // A newer yt-dlp usually fixes this: update now, whenever the last check was, and try once more.
        let update = ytdlp::update(&state, python, true, &announce(&progress))
            .expect("a forced update always runs");
        if !update.changed() {
            let note = match (&update.error, &update.after) {
                (Some(error), _) => format!("yt-dlp를 업데이트하지 못했습니다: {error}"),
                (None, Some(version)) => format!("yt-dlp는 이미 최신 버전({version})입니다."),
                (None, None) => "yt-dlp를 실행할 수 없습니다.".into(),
            };
            return Err(format!("{}\n({note})", failure.message));
        }
        let (before, after) = (
            update.before.as_deref().unwrap_or("없음"),
            update.after.as_deref().unwrap_or_default(),
        );
        if cancelled() {
            return Err("작업을 취소했습니다.".to_owned());
        }
        announce(&progress)(format!(
            "yt-dlp를 {before}에서 {after}로 업데이트했습니다. 다시 다운로드하는 중"
        ));
        download(&state, &launcher, &url, &target, &cancel, &progress).map_err(|retry| {
            format!(
                "{}\n(yt-dlp를 {before}에서 {after}로 업데이트한 뒤 다시 시도했지만 실패했습니다.)",
                retry.message
            )
        })
    })();
    backend::finish(&state.download, id);
    result
}

fn download(
    state: &Shared,
    launcher: &Launcher,
    url: &str,
    target: &Path,
    cancel: &std::sync::atomic::AtomicBool,
    progress: &Progress,
) -> Result<ImportedVideo, Failure> {
    let mut child = spawn(state, launcher, url, target)?;
    let _registration = ChildRegistration::new(state, child.id());
    let tree = match ProcessTree::attach(&child) {
        Ok(tree) => tree,
        Err(error) => {
            let _ = child.kill();
            let _ = child.wait();
            return Err(error.into());
        }
    };
    let stdout = child.stdout.take().unwrap();
    let stderr = child.stderr.take().unwrap();
    let (updates, errors_progress) = (progress.clone(), progress.clone());
    let output = thread::spawn(move || read_output(stdout, |event| updates(event)));
    let errors = thread::spawn(move || read_output(stderr, |event| errors_progress(event)));
    let status = backend::wait(&mut child, cancel, &state.shutdown);
    // Closing the job kills remaining FFmpeg/JS children before joining their output pipes.
    drop(tree);
    let output = output
        .join()
        .map_err(|_| "다운로드 결과를 읽을 수 없습니다.")?;
    let errors = errors
        .join()
        .map_err(|_| "다운로드 오류를 읽을 수 없습니다.")?;
    if !status?.success() {
        let detail = errors
            .errors
            .into_iter()
            .chain(output.errors)
            .collect::<Vec<_>>()
            .join("\n");
        let message = if detail.contains("No module named yt_dlp") {
            "다운로드 도구가 없습니다. npm run setup:backend로 설치해 주세요.".into()
        } else if detail.is_empty() {
            "영상을 다운로드할 수 없습니다. URL을 확인해 주세요.".into()
        } else {
            format!("영상을 다운로드할 수 없습니다:\n{detail}")
        };
        return Err(Failure { message, detail });
    }
    let video_id = output.video_id.or(errors.video_id);
    let path = output
        .path
        .or(errors.path)
        .ok_or("다운로드된 영상이 없습니다. 영상 URL을 확인해 주세요.")?
        .canonicalize()
        .map_err(|e| e.to_string())?;
    if path.parent() != Some(target) || !path.is_file() {
        return Err("다운로드된 영상의 저장 위치가 올바르지 않습니다.".into());
    }
    let path = finalize_filename(&path, video_id.as_deref())
        .map_err(|error| format!("다운로드한 영상의 파일명을 정리할 수 없습니다: {error}"))?;
    state.allow(&path)?;
    Ok(ImportedVideo {
        path: path.to_string_lossy().into_owned(),
        info: output.info.or(errors.info),
    })
}

#[cfg(windows)]
struct ProcessTree(windows_sys::Win32::Foundation::HANDLE);
#[cfg(windows)]
impl ProcessTree {
    fn attach(child: &Child) -> Result<Self, String> {
        use std::{mem::size_of, os::windows::io::AsRawHandle, ptr};
        use windows_sys::Win32::System::JobObjects::*;
        // The uniquely owned job closes on every return path, including app shutdown.
        unsafe {
            let job = Self(CreateJobObjectW(ptr::null(), ptr::null()));
            let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            if job.0.is_null()
                || SetInformationJobObject(
                    job.0,
                    JobObjectExtendedLimitInformation,
                    ptr::from_ref(&limits).cast(),
                    size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                ) == 0
                || AssignProcessToJobObject(job.0, child.as_raw_handle()) == 0
            {
                return Err(format!(
                    "다운로드 작업을 준비할 수 없습니다: {}",
                    std::io::Error::last_os_error()
                ));
            }
            Ok(job)
        }
    }
}
#[cfg(windows)]
impl Drop for ProcessTree {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                windows_sys::Win32::Foundation::CloseHandle(self.0);
            }
        }
    }
}
#[cfg(not(windows))]
struct ProcessTree;
#[cfg(not(windows))]
impl ProcessTree {
    fn attach(_child: &Child) -> Result<Self, String> {
        Ok(Self)
    }
}
#[cfg(not(windows))]
impl Drop for ProcessTree {
    fn drop(&mut self) {}
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn cancelling_a_download_stops_its_child_processes() {
        use std::sync::atomic::AtomicBool;
        use windows_sys::Win32::{
            Foundation::{CloseHandle, WAIT_OBJECT_0},
            System::Threading::{OpenProcess, WaitForSingleObject},
        };
        let mut child = backend::command("python").args(["-c", "import subprocess,sys,time; p=subprocess.Popen([sys.executable,'-c','import time; time.sleep(60)'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL); print(p.pid, flush=True); time.sleep(60)"])
            .stdout(Stdio::piped()).spawn().unwrap();
        let tree = ProcessTree::attach(&child).unwrap();
        let mut pid = String::new();
        BufReader::new(child.stdout.take().unwrap())
            .read_line(&mut pid)
            .unwrap();
        // SYNCHRONIZE grants only permission to wait for this test's own child process.
        let handle = unsafe { OpenProcess(0x00100000, 0, pid.trim().parse().unwrap()) };
        assert!(!handle.is_null());
        assert!(
            backend::wait(&mut child, &AtomicBool::new(true), &AtomicBool::new(false)).is_err()
        );
        drop(tree);
        assert_eq!(unsafe { WaitForSingleObject(handle, 5000) }, WAIT_OBJECT_0);
        unsafe {
            CloseHandle(handle);
        }
    }

    #[test]
    fn progress_accepts_missing_totals_and_paths_with_unicode() {
        let mut output = Output::default();
        let events = std::sync::Mutex::new(Vec::new());
        let emit = |event| events.lock().unwrap().push(event);
        output.line(
            r#"sub-sync:{"type":"progress","downloaded":50,"total":100}"#,
            &emit,
        );
        output.line(
            r#"sub-sync:{"type":"progress","downloaded":50,"total":"NA"}"#,
            &emit,
        );
        output.line(r#"sub-sync:{"type":"processing"}"#, &emit);
        output.line(
            r#"sub-sync:{"type":"done","path":"C:\\영상\\제목 [id].mp4"}"#,
            &emit,
        );
        assert_eq!(events.lock().unwrap()[0].progress, Some(0.5));
        assert_eq!(events.lock().unwrap()[1].progress, None);
        assert_eq!(events.lock().unwrap()[2].label, "영상 파일 준비 중");
        assert_eq!(output.path, Some(PathBuf::from("C:\\영상\\제목 [id].mp4")));
    }

    #[test]
    fn video_info_is_kept_apart_from_the_download_result() {
        let mut output = Output::default();
        let emit = |_| {};
        output.line(
            r#"sub-sync-info:{"title":"Pi Agent","chapters":[{"title":"Setup","start_time":0}]}"#,
            &emit,
        );
        output.line("sub-sync-info:NA", &emit);
        let info = output.info.as_ref().unwrap();
        assert_eq!(info.title.as_deref(), Some("Pi Agent"));
        assert_eq!(info.chapters, ["Setup"]);
        assert!(output.errors.is_empty() && output.path.is_none());
    }
}
