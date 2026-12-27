import { describe, expect, it } from 'vitest'
import {
  clearWorkflowSteps,
  resolveWorkflow,
  setWorkflowStep,
  workflowSummary
} from '../src/shared/workflow'
import type { Clip, ProjectWorkflow, TranscriptionRecord } from '../src/shared/types'

const clipWithWords: Clip = {
  id: 'c1',
  start: 0,
  end: 2,
  text: 'hello',
  words: [{ text: 'hello', start: 0, end: 1 }]
}

const sampleTranscription: TranscriptionRecord = {
  engine: 'faster-whisper',
  model: 'large-v3',
  device: 'cuda',
  language: 'en',
  detectedLanguage: 'en',
  vadFilter: true,
  startedAt: '2026-12-26T10:00:00.000Z',
  finishedAt: '2026-12-26T10:15:00.000Z'
}

describe('workflow helpers', () => {
  it('sets a step and optionally clears downstream steps', () => {
    const initial: ProjectWorkflow = {
      import: { status: 'done', detail: 'video.mp4' },
      transcribe: { status: 'done', detail: '자막 10개' },
      refine: { status: 'done', detail: '교정 2곳' },
      group: { status: 'done', detail: '문장 5개' },
      translate: { status: 'running', detail: '1/5 번역 중' }
    }
    const updated = setWorkflowStep(initial, 'transcribe', { status: 'done', detail: '자막 12개' }, { clearDownstream: true })
    expect(updated).toEqual({
      import: { status: 'done', detail: 'video.mp4' },
      transcribe: { status: 'done', detail: '자막 12개' }
    })
    expect(initial.translate?.status).toBe('running')

    const cleared = clearWorkflowSteps(initial, ['group', 'translate'])
    expect(cleared.group).toBeUndefined()
    expect(cleared.translate).toBeUndefined()
    expect(cleared.refine?.status).toBe('done')
  })

  it('maps running records to interrupted when no active run exists', () => {
    const workflow: ProjectWorkflow = {
      transcribe: { status: 'done', detail: '자막 20개' },
      refine: { status: 'done', detail: '고칠 곳 없음' },
      group: { status: 'running', startedAt: '2026-12-26T10:20:00.000Z' }
    }
    const idle = resolveWorkflow({ workflow, clips: [clipWithWords], activeRun: false })
    expect(idle.find((s) => s.key === 'group')?.status).toBe('interrupted')
    expect(workflowSummary(idle)).toMatchObject({
      label: '문장으로 묶기 진행 중 중단됨',
      tone: 'warning',
      interruptedStep: { key: 'group' },
      nextStep: { key: 'group' }
    })

    const active = resolveWorkflow({ workflow, clips: [clipWithWords], activeRun: true })
    expect(active.find((s) => s.key === 'group')?.status).toBe('running')
    expect(workflowSummary(active)).toMatchObject({
      label: '문장으로 묶기 진행 중',
      tone: 'neutral',
      interruptedStep: null,
      nextStep: { key: 'group' }
    })
  })

  it('infers legacy import and transcribe status when workflow records are absent', () => {
    const steps = resolveWorkflow({
      workflow: {},
      clips: [clipWithWords],
      transcription: sampleTranscription,
      videoInfo: { title: 'Sample Talk' },
      activeRun: false
    })
    expect(steps.find((s) => s.key === 'import')).toMatchObject({
      status: 'done',
      detail: 'Sample Talk',
      inferred: true
    })
    expect(steps.find((s) => s.key === 'transcribe')).toMatchObject({
      status: 'done',
      startedAt: sampleTranscription.startedAt,
      finishedAt: sampleTranscription.finishedAt,
      inferred: true
    })
    expect(steps.find((s) => s.key === 'refine')?.status).toBe('pending')
    expect(workflowSummary(steps)).toMatchObject({
      label: '자막 생성 완료 · 다음: 영어 다듬기',
      tone: 'neutral',
      nextStep: { key: 'refine' }
    })
  })

  it('prioritizes interrupted, running, failed, complete, cancelled, and next-step summaries', () => {
    expect(workflowSummary(resolveWorkflow({ workflow: {}, clips: [], activeRun: false }))).toBeNull()

    const failed = resolveWorkflow({
      workflow: {
        transcribe: { status: 'done' },
        refine: { status: 'failed', detail: 'CLI error' }
      },
      clips: [clipWithWords],
      activeRun: false
    })
    expect(workflowSummary(failed)).toMatchObject({
      label: '영어 다듬기 실패',
      tone: 'warning',
      nextStep: { key: 'refine' }
    })

    const allDone = resolveWorkflow({
      workflow: {
        transcribe: { status: 'done' },
        refine: { status: 'done' },
        group: { status: 'done' },
        translate: { status: 'done' }
      },
      clips: [clipWithWords],
      activeRun: false
    })
    expect(workflowSummary(allDone)).toMatchObject({
      label: '모든 단계 완료',
      tone: 'success',
      nextStep: null
    })

    const nonEnglishDone = resolveWorkflow({
      workflow: {
        transcribe: { status: 'done' },
        refine: { status: 'skipped' },
        group: { status: 'skipped' },
        translate: { status: 'skipped' }
      },
      clips: [clipWithWords],
      activeRun: false
    })
    expect(workflowSummary(nonEnglishDone)).toMatchObject({
      label: '자막 생성 완료',
      tone: 'success',
      nextStep: null
    })

    const cancelled = resolveWorkflow({
      workflow: {
        transcribe: { status: 'done' },
        refine: { status: 'cancelled' }
      },
      clips: [clipWithWords],
      activeRun: false
    })
    expect(workflowSummary(cancelled)).toMatchObject({
      label: '영어 다듬기 취소됨',
      tone: 'neutral',
      nextStep: { key: 'refine' }
    })
  })
})
