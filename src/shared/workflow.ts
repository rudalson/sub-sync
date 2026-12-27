import type {
  Clip,
  ProjectWorkflow,
  TranscriptionRecord,
  VideoInfo,
  WorkflowStepKey,
  WorkflowStepRecord,
  WorkflowStepStatus
} from './types'

export const WORKFLOW_STEPS: ReadonlyArray<{ key: WorkflowStepKey; label: string }> = [
  { key: 'import', label: '영상 가져오기' },
  { key: 'transcribe', label: '자막 생성' },
  { key: 'refine', label: '영어 다듬기' },
  { key: 'group', label: '문장으로 묶기' },
  { key: 'translate', label: 'Agent 번역' }
]

export const WORKFLOW_STEP_KEYS: readonly WorkflowStepKey[] = WORKFLOW_STEPS.map((step) => step.key)
export const WORKFLOW_STEP_STATUSES: readonly WorkflowStepStatus[] = ['running', 'done', 'failed', 'cancelled', 'skipped']

export type ResolvedWorkflowStatus = WorkflowStepStatus | 'interrupted' | 'pending'

export interface ResolvedWorkflowStep {
  key: WorkflowStepKey
  label: string
  status: ResolvedWorkflowStatus
  detail?: string
  startedAt?: string
  finishedAt?: string
  inferred?: boolean
}

export interface WorkflowSummary {
  label: string
  tone: 'neutral' | 'success' | 'warning'
  interruptedStep: ResolvedWorkflowStep | null
  nextStep: ResolvedWorkflowStep | null
}

const PROCESSING_KEYS: readonly WorkflowStepKey[] = ['transcribe', 'refine', 'group', 'translate']

export function setWorkflowStep(
  workflow: ProjectWorkflow,
  key: WorkflowStepKey,
  record: WorkflowStepRecord,
  options?: { clearDownstream?: boolean }
): ProjectWorkflow {
  const next: ProjectWorkflow = { ...workflow, [key]: record }
  if (options?.clearDownstream) {
    const index = WORKFLOW_STEP_KEYS.indexOf(key)
    if (index >= 0) {
      for (const downstream of WORKFLOW_STEP_KEYS.slice(index + 1)) {
        delete next[downstream]
      }
    }
  }
  return next
}

export function clearWorkflowSteps(workflow: ProjectWorkflow, keys: readonly WorkflowStepKey[]): ProjectWorkflow {
  const next: ProjectWorkflow = { ...workflow }
  for (const key of keys) delete next[key]
  return next
}

export interface ResolveWorkflowInput {
  workflow?: ProjectWorkflow | null
  clips: Clip[]
  transcription?: TranscriptionRecord | null
  videoInfo?: VideoInfo | null
  activeRun: boolean
}

export function resolveWorkflow({
  workflow,
  clips,
  transcription,
  videoInfo,
  activeRun
}: ResolveWorkflowInput): ResolvedWorkflowStep[] {
  const hasWords = clips.some((clip) => clip.words.length > 0)
  return WORKFLOW_STEPS.map(({ key, label }) => {
    const record = workflow?.[key]
    if (record) {
      return {
        key,
        label,
        status: record.status === 'running' && !activeRun ? 'interrupted' : record.status,
        ...(record.detail !== undefined ? { detail: record.detail } : {}),
        ...(record.startedAt !== undefined ? { startedAt: record.startedAt } : {}),
        ...(record.finishedAt !== undefined ? { finishedAt: record.finishedAt } : {})
      }
    }
    if (key === 'import' && videoInfo) {
      return {
        key,
        label,
        status: 'done',
        detail: videoInfo.title ?? 'URL에서 가져온 영상',
        inferred: true
      }
    }
    if (key === 'transcribe' && (transcription || hasWords)) {
      return {
        key,
        label,
        status: 'done',
        ...(transcription ? { startedAt: transcription.startedAt, finishedAt: transcription.finishedAt } : {}),
        inferred: true
      }
    }
    return { key, label, status: 'pending' }
  })
}

export function workflowSummary(steps: ResolvedWorkflowStep[]): WorkflowSummary | null {
  const interrupted = steps.find((step) => step.status === 'interrupted')
  if (interrupted) {
    return { label: `${interrupted.label} 진행 중 중단됨`, tone: 'warning', interruptedStep: interrupted, nextStep: interrupted }
  }
  const running = steps.find((step) => step.status === 'running')
  if (running) {
    return { label: `${running.label} 진행 중`, tone: 'neutral', interruptedStep: null, nextStep: running }
  }
  const failed = steps.find((step) => step.status === 'failed')
  if (failed) {
    return { label: `${failed.label} 실패`, tone: 'warning', interruptedStep: null, nextStep: failed }
  }

  const core = PROCESSING_KEYS.map((key) => steps.find((step) => step.key === key)!).filter(Boolean)
  const hasDoneOrCancelled = core.some((step) => step.status === 'done' || step.status === 'cancelled')
  if (!hasDoneOrCancelled) return null

  const hasDone = core.some((step) => step.status === 'done')
  const allComplete = hasDone && core.every((step) => step.status === 'done' || step.status === 'skipped')
  if (allComplete) {
    const translate = core.find((step) => step.key === 'translate')
    return {
      label: translate?.status === 'skipped' ? '자막 생성 완료' : '모든 단계 완료',
      tone: 'success',
      interruptedStep: null,
      nextStep: null
    }
  }

  const lastDoneIndex = core.reduce((last, step, index) => (step.status === 'done' ? index : last), -1)
  const lastCancelledIndex = core.reduce((last, step, index) => (step.status === 'cancelled' ? index : last), -1)
  if (lastCancelledIndex > lastDoneIndex) {
    const cancelled = core[lastCancelledIndex]
    return { label: `${cancelled.label} 취소됨`, tone: 'neutral', interruptedStep: null, nextStep: cancelled }
  }

  const lastDone = core[lastDoneIndex]
  const nextStep = core.slice(lastDoneIndex + 1).find((step) => step.status === 'pending' || step.status === 'cancelled') ?? null
  return {
    label: `${lastDone.label} 완료${nextStep ? ` · 다음: ${nextStep.label}` : ''}`,
    tone: 'neutral',
    interruptedStep: null,
    nextStep
  }
}
