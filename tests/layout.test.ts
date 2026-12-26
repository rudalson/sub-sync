import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  clampVideoRatio, DEFAULT_VIDEO_RATIO, DIVIDER_WIDTH, estimateClipHeight, loadVideoRatio,
  saveVideoRatio, shouldAdjustClipScroll, shouldFollowClipScroll, videoRatioAt, WORKSPACE_RATIO_KEY, workspaceLimits
} from '../src/renderer/src/layout'

let saved: Map<string, string>
beforeEach(() => {
  saved = new Map()
  vi.stubGlobal('window', { localStorage: {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => saved.set(key, value)
  } })
})
afterEach(() => vi.unstubAllGlobals())

describe('workspace sizing', () => {
  it.each([780, 1100, 1600, 2560])('keeps both panes usable at width %s', (width) => {
    const available = width - DIVIDER_WIDTH
    for (const preferred of [-1, 0.3, DEFAULT_VIDEO_RATIO, 0.75, 2]) {
      const ratio = clampVideoRatio(preferred, width)
      expect(ratio * available).toBeGreaterThanOrEqual(360 - 1e-6)
      expect((1 - ratio) * available).toBeGreaterThanOrEqual(400 - 1e-6)
      expect(ratio).toBeGreaterThanOrEqual(0.3)
      expect(ratio).toBeLessThanOrEqual(0.75)
    }
  })
  it('shares an unusually narrow window without overflowing', () => {
    const limits = workspaceLimits(500)
    expect(limits.min).toBe(limits.max)
    expect(clampVideoRatio(0, 500)).toBe(limits.min)
    expect(clampVideoRatio(1, 500)).toBe(limits.max)
  })
  it('tracks the pointer without jumping when the handle is grabbed off-center', () => {
    const width = 1600
    const left = 100
    const available = width - DIVIDER_WIDTH
    for (const offset of [1, 5, 9]) {
      expect(videoRatioAt(left + available * 0.58 + offset, left, width, offset)).toBeCloseTo(0.58)
      expect(videoRatioAt(left + available * 0.7 + offset, left, width, offset)).toBeCloseTo(0.7)
    }
    expect(videoRatioAt(-1000, left, width, 5)).toBe(workspaceLimits(width).min)
    expect(videoRatioAt(5000, left, width, 5)).toBe(workspaceLimits(width).max)
  })
  it('remembers the preferred ratio while fitting smaller windows temporarily', () => {
    saveVideoRatio(0.75)
    expect(loadVideoRatio()).toBe(0.75)
    expect(clampVideoRatio(loadVideoRatio(), 1100)).toBeLessThan(0.75)
    expect(loadVideoRatio()).toBe(0.75)
    saveVideoRatio(DEFAULT_VIDEO_RATIO)
    expect(loadVideoRatio()).toBe(DEFAULT_VIDEO_RATIO)
  })
  it.each(['', 'broken', 'NaN', 'Infinity'])('recovers from an invalid saved value %s', (value) => {
    saved.set(WORKSPACE_RATIO_KEY, value)
    expect(loadVideoRatio()).toBe(DEFAULT_VIDEO_RATIO)
  })
  it('continues resizing when storage is unavailable', () => {
    vi.stubGlobal('window', { get localStorage() { throw new Error('Storage unavailable') } })
    expect(loadVideoRatio()).toBe(DEFAULT_VIDEO_RATIO)
    expect(() => saveVideoRatio(0.7)).not.toThrow()
    expect(clampVideoRatio(0.7, 1600)).toBeCloseTo(0.7)
  })
})

describe('clip list scroll helpers', () => {
  it('follows the active clip only when enabled, active, and not in fullscreen', () => {
    expect(shouldFollowClipScroll(true, 'clip-1', false)).toBe(true)
    expect(shouldFollowClipScroll(true, 'clip-1', true)).toBe(false)
    expect(shouldFollowClipScroll(false, 'clip-1', false)).toBe(false)
    expect(shouldFollowClipScroll(true, null, false)).toBe(false)
    expect(shouldFollowClipScroll(false, null, true)).toBe(false)
  })

  it('never adjusts scroll position while scrolling backward', () => {
    expect(shouldAdjustClipScroll({ start: 0, end: 200 }, 500, 'backward')).toBe(false)
    expect(shouldAdjustClipScroll({ start: 400, end: 600 }, 500, 'backward')).toBe(false)
  })

  it('only adjusts scroll position for items completely above the viewport', () => {
    expect(shouldAdjustClipScroll({ start: 0, end: 200 }, 500, 'forward')).toBe(true)
    expect(shouldAdjustClipScroll({ start: 0, end: 500 }, 500, null)).toBe(true)
    expect(shouldAdjustClipScroll({ start: 400, end: 600 }, 500, 'forward')).toBe(false)
    expect(shouldAdjustClipScroll({ start: 400, end: 600 }, 500, null)).toBe(false)
  })

  it('estimates short and wordless clip heights around a compact card', () => {
    expect(estimateClipHeight({ text: '안녕', words: [] }, 560)).toBe(167)
    expect(estimateClipHeight({ text: '', words: [] }, 560)).toBe(167)
  })

  it('grows height estimates for long words, silence chips, wrapped Korean text, newlines, and narrow widths', () => {
    const shortWords = [{ text: 'hello', start: 0, end: 0.5 }, { text: 'world', start: 0.6, end: 1 }]
    const manyWords = Array.from({ length: 24 }, (_, i) => ({ text: 'word' + i, start: i * 0.5, end: i * 0.5 + 0.4 }))
    const withSilences = Array.from({ length: 12 }, (_, i) => ({ text: 'word', start: i * 1.2, end: i * 1.2 + 0.3 }))
    const withoutSilences = Array.from({ length: 12 }, (_, i) => ({ text: 'word', start: i * 0.4, end: i * 0.4 + 0.3 }))

    const shortHeight = estimateClipHeight({ text: '짧은 자막', words: shortWords }, 560)
    expect(estimateClipHeight({ text: '짧은 자막', words: manyWords }, 560)).toBeGreaterThan(shortHeight)
    expect(estimateClipHeight({ text: '짧은 자막', words: withSilences }, 420)).toBeGreaterThan(
      estimateClipHeight({ text: '짧은 자막', words: withoutSilences }, 420)
    )
    expect(estimateClipHeight({ text: '아주 긴 한국어 자막 문장입니다. '.repeat(6), words: shortWords }, 560)).toBeGreaterThan(shortHeight)
    expect(estimateClipHeight({ text: '첫째 줄\n둘째 줄\n셋째 줄', words: shortWords }, 560)).toBeGreaterThan(shortHeight)
    expect(estimateClipHeight({ text: '아주 긴 한국어 자막 문장입니다. '.repeat(4), words: manyWords }, 360)).toBeGreaterThan(
      estimateClipHeight({ text: '아주 긴 한국어 자막 문장입니다. '.repeat(4), words: manyWords }, 720)
    )
  })

  it('falls back to the default width when container width is invalid', () => {
    const clip = { text: '자막 테스트 문장입니다', words: [{ text: 'subtitle', start: 0, end: 0.5 }] }
    const expected = estimateClipHeight(clip, 560)
    expect(estimateClipHeight(clip)).toBe(expected)
    expect(estimateClipHeight(clip, 0)).toBe(expected)
    expect(estimateClipHeight(clip, Number.NaN)).toBe(expected)
  })
})
