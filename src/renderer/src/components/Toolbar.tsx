import { Bot, Captions, Combine, Download, FileUp, FileVideo2, FolderOpen, Info, Redo2, Settings, Undo2, Upload, WandSparkles, Zap } from 'lucide-react'
import { useMemo } from 'react'
import { resolveWorkflow, workflowSummary, type ResolvedWorkflowStatus, type ResolvedWorkflowStep } from '../../../shared/workflow'
import type { WorkflowStepKey } from '../../../shared/types'
import englishFlag from '../assets/flags/us.svg'
import koreanFlag from '../assets/flags/kr.svg'
import { usePlayback } from '../player'
import { useStore } from '../store'
import { SaveControl } from './SaveControl'

/** Windows paths compare without case and with either slash. */
const samePath = (a: string, b: string) => a.replace(/\//g, '\\').toLowerCase() === b.replace(/\//g, '\\').toLowerCase()

const subtitleLanguages: Record<string, { label: string; flag: string }> = {
  en: { label: '영어', flag: englishFlag },
  eng: { label: '영어', flag: englishFlag },
  ko: { label: '한국어', flag: koreanFlag },
  kor: { label: '한국어', flag: koreanFlag }
}

const STEP_STATUS_LABELS: Record<ResolvedWorkflowStatus, string> = {
  pending: '미실행',
  running: '진행 중',
  interrupted: '진행 중 중단됨',
  done: '완료',
  failed: '실패',
  cancelled: '취소됨',
  skipped: '건너뜀'
}

export function Toolbar() {
  const fullscreen = usePlayback((state) => state.fullscreen)
  const media = useStore((state) => state.media)
  const clips = useStore((state) => state.clips)
  const transcription = useStore((state) => state.transcription)
  const videoInfo = useStore((state) => state.videoInfo)
  const workflow = useStore((state) => state.workflow)
  const projectPath = useStore((state) => state.projectPath)
  const dirty = useStore((state) => state.projectDirty)
  const hasClips = clips.length > 0
  const hasWords = clips.some((clip) => clip.words.length > 0)
  const canUndo = useStore((state) => state.past.length > 0)
  const canRedo = useStore((state) => state.future.length > 0)
  const projectSubtitles = useStore((state) => state.projectSubtitles)
  // The loaded subtitle is also where SRT 저장 writes, so its flag shows which language is being edited.
  const srtPath = useStore((state) => state.srtPath)
  const currentSubtitle = srtPath === null ? undefined : projectSubtitles.find((subtitle) => samePath(subtitle.path, srtPath))
  const busy = useStore((state) => state.job !== null || state.pipeline !== null)
  const name = (projectPath ?? media?.path)?.split(/[\\/]/).pop() ?? '새 프로젝트'
  // Before a video is open the empty state already says how to start; the header does not repeat it.
  const status = !media ? null
    : !projectPath ? '프로젝트로 저장해 편집을 이어가세요'
      : dirty ? '저장하지 않은 변경 사항이 있습니다' : '프로젝트 저장됨'

  const workflowSteps = useMemo(
    () => (media ? resolveWorkflow({ workflow, clips, transcription, videoInfo, activeRun: busy }) : []),
    [media, workflow, clips, transcription, videoInfo, busy]
  )
  const summary = useMemo(() => workflowSummary(workflowSteps), [workflowSteps])
  const stepMap = useMemo(
    () => new Map<WorkflowStepKey, ResolvedWorkflowStep>(workflowSteps.map((step) => [step.key, step])),
    [workflowSteps]
  )
  const stepDot = (key: WorkflowStepKey) => {
    if (!media) return null
    const step = stepMap.get(key)
    if (!step || !['done', 'interrupted', 'failed', 'running'].includes(step.status)) return null
    return <span className={'step-dot ' + step.status} aria-hidden="true" />
  }
  const stepTitle = (key: WorkflowStepKey, base?: string) => {
    if (!media) return base
    const step = stepMap.get(key)
    if (!step || step.status === 'pending') return base
    const label = step.inferred ? `${STEP_STATUS_LABELS[step.status]} · 추정` : STEP_STATUS_LABELS[step.status]
    const extra = `${label}${step.detail ? ` (${step.detail})` : ''}`
    return base ? `${base}\n현재 상태: ${extra}` : extra
  }

  return (
    <header className="toolbar" inert={fullscreen}>
      <div className="project-bar glass">
        <div className="project-identity">
          <div className="project-name" title={projectPath ?? media?.path}>{name}</div>
          {status && (
            <div className={media && dirty ? 'project-state unsaved' : 'project-state'}>
              {media && dirty && <span className="state-dot" aria-hidden="true" />}
              <span className="project-state-text">{status}</span>
              {media && summary && (
                <button
                  type="button"
                  className={'workflow-pill ' + summary.tone}
                  disabled={busy}
                  title="프로젝트 정보에서 단계별 진행 상태를 봅니다"
                  onClick={() => useStore.getState().setDialog('projectInfo')}
                >
                  <span className="workflow-dot" aria-hidden="true" />
                  {summary.label}
                </button>
              )}
            </div>
          )}
        </div>
        <div className="project-actions" aria-label="프로젝트 도구">
          <button
            className="one-shot-button"
            disabled={busy}
            onClick={() => useStore.getState().setDialog('oneShot')}
            title="URL 영상을 가져와 자막 생성 · 영어 다듬기 · 문장으로 묶기 · Agent 번역까지 한 번에 진행합니다"
          >
            <Zap size={16} aria-hidden="true" />영상 한번에
          </button>
          <button onClick={() => void useStore.getState().openProject()} title="프로젝트 열기 (Ctrl+O)">
            <FolderOpen size={16} aria-hidden="true" />프로젝트 열기
          </button>
          <SaveControl
            label="프로젝트 저장" disabled={!media} shortcut="Ctrl+S"
            saveAsLabel="다른 이름으로 저장" saveAsShortcut="Ctrl+Shift+S"
            onSave={() => void useStore.getState().saveProject()}
            onSaveAs={() => void useStore.getState().saveProject(true)}
          />
          <button
            disabled={busy}
            onClick={() => useStore.getState().setDialog('settings')}
            title="음성 인식 모델, 자막 길이, 단어 사전"
          >
            <Settings size={16} aria-hidden="true" />설정
          </button>
          <button
            disabled={!media || busy}
            onClick={() => useStore.getState().setDialog('projectInfo')}
            title="영상, 작업 진행 단계, 음성 인식에 쓴 모델과 설정, 단어 없이 소리만 있는 구간을 봅니다"
          >
            <Info size={16} aria-hidden="true" />프로젝트 정보
          </button>
          <span className="action-divider" aria-hidden="true" />
          <button className="export-button" disabled={!media || !hasClips} onClick={() => useStore.getState().setDialog('export')}>
            <Upload size={16} aria-hidden="true" />영상 내보내기
          </button>
        </div>
      </div>
      <nav className="command-bar glass" aria-label="자막 작업 도구">
        {/* All quiet: the next step's accent lives on the empty state's own button, said once. */}
        <div className="command-group">
          <button className="quiet" disabled={busy} onClick={() => useStore.getState().setDialog('import')}>
            <Download size={16} aria-hidden="true" />영상 가져오기
          </button>
          <button className="quiet" onClick={() => void useStore.getState().openMedia()}>
            <FileVideo2 size={16} aria-hidden="true" />영상 열기
          </button>
          <button className="quiet" disabled={!media} onClick={() => useStore.getState().setDialog('stt')} title={stepTitle('transcribe')}>
            <Captions size={16} aria-hidden="true" />자막 생성{stepDot('transcribe')}
          </button>
          <button
            className="quiet"
            disabled={busy || !hasWords}
            onClick={() => void useStore.getState().startRefine()}
            title={stepTitle('refine', 'Agent가 잘못 들린 단어와 빠진 문장부호를 찾아 고칩니다')}
          >
            <WandSparkles size={16} aria-hidden="true" />영어 다듬기{stepDot('refine')}
          </button>
          <button className="quiet" disabled={!hasClips} onClick={() => useStore.getState().setDialog('sentenceBoundary')} title={stepTitle('group')}>
            <Combine size={16} aria-hidden="true" />문장으로 묶기{stepDot('group')}
          </button>
          <button
            className="quiet"
            disabled={busy || !hasClips}
            onClick={() => useStore.getState().setDialog('agentTranslate')}
            title={stepTitle('translate', 'Agent를 사용해 한국어 자막으로 번역합니다')}
          >
            <Bot size={16} aria-hidden="true" />Agent 번역{stepDot('translate')}
          </button>
        </div>
        <div className="command-group secondary-tools">
          <button className="quiet" disabled={busy} onClick={() => void useStore.getState().loadSrt()}>
            <FileUp size={16} aria-hidden="true" />SRT 불러오기
          </button>
          {media && projectSubtitles.length > 0 && (
            <div className="project-subtitles" role="group" aria-label="프로젝트 폴더의 자막">
              {projectSubtitles.map((subtitle) => {
                const language = subtitleLanguages[subtitle.language?.split('-')[0] ?? '']
                const label = language?.label ?? subtitle.language?.toUpperCase() ?? '기본'
                const filename = subtitle.path.split(/[\\/]/).pop()
                const current = subtitle === currentSubtitle
                const state = current ? 'current' : currentSubtitle ? 'other' : 'idle'
                return (
                  <button
                    key={subtitle.path}
                    className={`quiet project-subtitle-button ${state}`}
                    disabled={busy}
                    aria-pressed={current}
                    title={current
                      ? `${label} 자막 편집 중 · SRT 저장 시 이 파일에 저장됩니다\n${subtitle.path}\n누르면 다시 불러옵니다`
                      : `${label} 자막 불러오기\n${subtitle.path}`}
                    aria-label={current ? `${label} 자막 편집 중 (${filename}), 누르면 다시 불러오기` : `${label} 자막 불러오기 (${filename})`}
                    onClick={() => void useStore.getState().loadSrt(subtitle.path)}
                  >
                    {language
                      ? <img className="subtitle-flag" src={language.flag} width={24} height={16} alt="" aria-hidden="true" />
                      : <span className="subtitle-language" aria-hidden="true">{subtitle.language?.toUpperCase() ?? 'SRT'}</span>}
                    {current && <span className="subtitle-current-label" aria-hidden="true">{label}</span>}
                  </button>
                )
              })}
            </div>
          )}
          <SaveControl
            label="SRT 저장" disabled={!hasClips} shortcut="Ctrl+Alt+S"
            saveAsLabel="SRT 다른 이름으로" saveAsShortcut="Ctrl+Alt+Shift+S"
            onSave={() => void useStore.getState().saveSrt()}
            onSaveAs={() => void useStore.getState().saveSrt(true)}
          />
          <span className="action-divider" aria-hidden="true" />
          <button className="quiet" disabled={!canUndo} onClick={() => useStore.getState().undo()} title="실행 취소 (Ctrl+Z)">
            <Undo2 size={16} aria-hidden="true" />실행 취소
          </button>
          <button className="quiet" disabled={!canRedo} onClick={() => useStore.getState().redo()} title="다시 실행 (Ctrl+Y)">
            <Redo2 size={16} aria-hidden="true" />다시 실행
          </button>
        </div>
      </nav>
    </header>
  )
}
