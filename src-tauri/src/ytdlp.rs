//! Keeping the app's own yt-dlp current.
//!
//! Sites such as YouTube change often, and a yt-dlp a few weeks old starts failing with
//! `HTTP Error 403`. The app updates the yt-dlp in its own venv with pip: at most once a day
//! before a download (and once at start-up), and at once when a download fails in a way a newer
//! yt-dlp usually fixes. An update that leaves yt-dlp unable to start is rolled back.
//! Only the app's venv is touched: a yt-dlp the user installed elsewhere is theirs to manage.

use crate::{backend::Backend, files};
use serde::{Deserialize, Serialize};
use std::{
    io::Read,
    path::Path,
    process::Stdio,
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

/// How long a check stays fresh before the next download looks for a newer yt-dlp.
pub const CHECK_INTERVAL: Duration = Duration::from_secs(24 * 60 * 60);
const PIP_TIMEOUT: Duration = Duration::from_secs(300);
const VERSION_TIMEOUT: Duration = Duration::from_secs(60);
const PACKAGE: &str = "yt-dlp[default]";

/// What the last check found, kept in `components.json` next to the settings.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Record {
    /// Seconds since 1970 when pip last looked for a newer yt-dlp, whether or not it found one.
    pub checked_at: u64,
    pub version: Option<String>,
}

#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Components {
    #[serde(default)]
    yt_dlp: Record,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Update {
    pub before: Option<String>,
    pub after: Option<String>,
    /// Why the update did not go through; yt-dlp then stays as it was.
    pub error: Option<String>,
}
impl Update {
    pub fn changed(&self) -> bool {
        self.after.is_some() && self.after != self.before
    }
}

/// True when a failed download says something a newer yt-dlp usually fixes.
pub fn needs_newer(detail: &str) -> bool {
    [
        "HTTP Error 403",
        "older than 90 days",
        "Sign in to confirm",
        "nsig extraction failed",
        "ignature extraction failed",
        "Precondition check failed",
        "Unable to extract",
        "Requested format is not available",
    ]
    .iter()
    .any(|mark| detail.contains(mark))
}

pub fn record(data_dir: &Path) -> Record {
    std::fs::read(data_dir.join("components.json"))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Components>(&bytes).ok())
        .map(|components| components.yt_dlp)
        .unwrap_or_default()
}

fn save(data_dir: &Path, record: Record) {
    let components = Components { yt_dlp: record };
    if let Ok(bytes) = serde_json::to_vec_pretty(&components) {
        // A record that cannot be written only means the next download checks again.
        let _ = files::atomic_write(&data_dir.join("components.json"), &bytes);
    }
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_secs())
}

/// Updates the yt-dlp of `python` when the last check is older than CHECK_INTERVAL, or always
/// when `force` is set. None means no check was due.
pub fn update(
    state: &Backend,
    python: &Path,
    force: bool,
    progress: &dyn Fn(String),
) -> Option<Update> {
    // A download waits here while another thread's update runs, then sees that check.
    let _lock = state
        .ytdlp_update
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let checked = record(&state.data_dir).checked_at;
    let started = now();
    if !force && started.saturating_sub(checked) < CHECK_INTERVAL.as_secs() {
        return None;
    }
    progress("yt-dlp 업데이트 확인 중".into());
    let before = version(python);
    let mut args = vec!["--upgrade"];
    if before.is_none() {
        // Missing, or left half-installed: install it again rather than trusting pip's records.
        args.push("--force-reinstall");
    }
    args.push(PACKAGE);
    let mut error = pip(python, &args).err();
    let mut after = version(python);
    if after.is_none() {
        if let Some(previous) = &before {
            progress(format!("yt-dlp를 이전 버전 {previous}로 되돌리는 중"));
            let pinned = format!("{PACKAGE}=={previous}");
            let rollback = pip(python, &["--force-reinstall", &pinned]).err();
            after = version(python);
            let reason = error
                .take()
                .unwrap_or_else(|| "업데이트한 yt-dlp가 실행되지 않습니다.".into());
            error = Some(match rollback {
                Some(rollback) => format!("{reason} (되돌리기도 실패했습니다: {rollback})"),
                None => format!("{reason} (이전 버전 {previous}로 되돌렸습니다.)"),
            });
        }
    }
    save(
        &state.data_dir,
        Record {
            checked_at: started,
            version: after.clone(),
        },
    );
    Some(Update {
        before,
        after,
        error,
    })
}

/// The installed yt-dlp's version, or None when it is missing or does not start.
pub fn version(python: &Path) -> Option<String> {
    let (success, stdout, _) = run(python, &["-m", "yt_dlp", "--version"], VERSION_TIMEOUT).ok()?;
    let version = stdout.lines().next()?.trim();
    (success && !version.is_empty()).then(|| version.to_owned())
}

fn pip(python: &Path, args: &[&str]) -> Result<(), String> {
    let mut command = vec![
        "-m",
        "pip",
        "install",
        "--disable-pip-version-check",
        "--no-input",
        "--timeout",
        "15",
        "--retries",
        "1",
    ];
    command.extend_from_slice(args);
    let (success, stdout, stderr) = run(python, &command, PIP_TIMEOUT)?;
    if success {
        return Ok(());
    }
    let detail: Vec<&str> = stderr
        .lines()
        .chain(stdout.lines())
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect();
    let tail = detail[detail.len().saturating_sub(3)..].join(" / ");
    Err(if tail.is_empty() {
        "pip가 yt-dlp를 설치하지 못했습니다.".into()
    } else {
        format!("pip가 yt-dlp를 설치하지 못했습니다: {tail}")
    })
}

/// Runs to the end or the timeout. Not registered for cancelling: stopping pip halfway through
/// replacing files would break yt-dlp, so a cancelled import waits for the update instead.
fn run(python: &Path, args: &[&str], timeout: Duration) -> Result<(bool, String, String), String> {
    let mut child = crate::backend::command(python)
        .args(args)
        .env("PYTHONUTF8", "1")
        .env("PYTHONIOENCODING", "utf-8")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Python을 실행할 수 없습니다: {e}"))?;
    let drain = |mut pipe: Box<dyn Read + Send>| {
        thread::spawn(move || {
            let mut bytes = Vec::new();
            let _ = pipe.read_to_end(&mut bytes);
            String::from_utf8_lossy(&bytes).into_owned()
        })
    };
    let stdout = drain(Box::new(child.stdout.take().unwrap()));
    let stderr = drain(Box::new(child.stderr.take().unwrap()));
    let deadline = Instant::now() + timeout;
    let status = loop {
        if let Some(status) = child.try_wait().map_err(|e| e.to_string())? {
            break status;
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!(
                "yt-dlp 업데이트가 {}초 안에 끝나지 않았습니다.",
                timeout.as_secs()
            ));
        }
        thread::sleep(Duration::from_millis(50));
    };
    Ok((
        status.success(),
        stdout.join().unwrap_or_default(),
        stderr.join().unwrap_or_default(),
    ))
}
