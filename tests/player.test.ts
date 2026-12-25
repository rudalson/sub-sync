import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { attachVideo, formatTimecode, fullscreenKeyAction, setFullscreen, toggleFullscreen, usePlayback, videoLoaded, type FullscreenKeyEvent } from '../src/renderer/src/player'

class Video extends EventTarget {
  currentTime = 0
  duration = 120
  playbackRate = 1
  paused = true
  ended = false
}
const raf = vi.fn(() => 1)
const cancel = vi.fn()
beforeEach(() => {
  vi.stubGlobal('requestAnimationFrame', raf)
  vi.stubGlobal('cancelAnimationFrame', cancel)
  raf.mockClear()
  cancel.mockClear()
  usePlayback.setState(usePlayback.getInitialState(), true)
})
afterEach(() => {
  attachVideo(null)
  vi.unstubAllGlobals()
})

describe('playback clock', () => {
  it('does not poll the renderer while a video is paused', () => {
    const video = new Video()
    attachVideo(video as unknown as HTMLVideoElement)
    expect(raf).not.toHaveBeenCalled()
    video.currentTime = 20
    video.dispatchEvent(new Event('seeked'))
    expect(usePlayback.getState().time).toBe(20)
    expect(raf).not.toHaveBeenCalled()
  })
  it('updates during play and releases listeners when the video is detached', () => {
    const video = new Video()
    const element = video as unknown as HTMLVideoElement
    videoLoaded(element)
    attachVideo(element)
    video.paused = false
    video.currentTime = 1
    video.dispatchEvent(new Event('play'))
    expect(usePlayback.getState().time).toBe(1)
    expect(raf).toHaveBeenCalledTimes(1)
    video.paused = true
    video.dispatchEvent(new Event('pause'))
    expect(cancel).toHaveBeenCalled()
    attachVideo(null)
    video.currentTime = 2
    video.dispatchEvent(new Event('seeked'))
    expect(usePlayback.getState().time).toBe(1)
  })
})

describe('editing timecodes', () => {
  it('shows the sub-second boundaries used in subtitle editing', () => {
    expect(formatTimecode(5.98)).toBe('00:05.980')
    expect(formatTimecode(7.56)).toBe('00:07.560')
  })
  it('carries rounded milliseconds across minute and hour boundaries', () => {
    expect(formatTimecode(59.9996)).toBe('01:00.000')
    expect(formatTimecode(3599.9996)).toBe('01:00:00.000')
    expect(formatTimecode(3661.1234)).toBe('01:01:01.123')
  })
  it('keeps unavailable or negative playback times readable', () => {
    expect(formatTimecode(-1)).toBe('00:00.000')
    expect(formatTimecode(Number.NaN)).toBe('00:00.000')
    expect(formatTimecode(Number.POSITIVE_INFINITY)).toBe('00:00.000')
  })
})

function keyEvent(overrides: Partial<FullscreenKeyEvent>): FullscreenKeyEvent {
  return {
    key: '',
    code: '',
    ctrlKey: false,
    altKey: false,
    metaKey: false,
    shiftKey: false,
    repeat: false,
    ...overrides
  }
}

describe('fullscreen state and shortcuts', () => {
  it('toggles fullscreen through the native bridge and skips redundant calls', async () => {
    const native = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('window', { api: { setFullscreen: native } })

    await setFullscreen(false)
    expect(native).not.toHaveBeenCalled()

    await toggleFullscreen()
    expect(usePlayback.getState().fullscreen).toBe(true)
    expect(native).toHaveBeenCalledExactlyOnceWith(true)

    await setFullscreen(true)
    expect(native).toHaveBeenCalledTimes(1)

    await toggleFullscreen()
    expect(usePlayback.getState().fullscreen).toBe(false)
    expect(native).toHaveBeenLastCalledWith(false)
  })

  it('rolls back on native failure unless superseded by a newer request', async () => {
    let rejectFirst!: (error: Error) => void
    let resolveSecond!: () => void
    const native = vi.fn()
      .mockRejectedValueOnce(new Error('denied'))
      .mockImplementationOnce(() => new Promise<void>((_, reject) => { rejectFirst = reject }))
      .mockImplementationOnce(() => new Promise<void>((resolve) => { resolveSecond = resolve }))
    vi.stubGlobal('window', { api: { setFullscreen: native } })

    await setFullscreen(true)
    expect(usePlayback.getState().fullscreen).toBe(false)

    const stale = setFullscreen(true)
    expect(usePlayback.getState().fullscreen).toBe(true)
    const latest = setFullscreen(false)
    expect(usePlayback.getState().fullscreen).toBe(false)

    rejectFirst(new Error('stale error'))
    resolveSecond()
    await Promise.all([stale, latest])
    expect(usePlayback.getState().fullscreen).toBe(false)
  })

  it('enters fullscreen on f, F, and Korean IME KeyF when allowed', () => {
    const base = { fullscreen: false, hasMedia: true, typing: false, onControl: false }
    expect(fullscreenKeyAction(keyEvent({ key: 'f', code: 'KeyF' }), base)).toBe(true)
    expect(fullscreenKeyAction(keyEvent({ key: 'F', code: 'KeyF', shiftKey: true }), base)).toBe(true)
    expect(fullscreenKeyAction(keyEvent({ key: 'ㄹ', code: 'KeyF' }), base)).toBe(true)
    expect(fullscreenKeyAction(keyEvent({ key: 'Process', code: 'KeyF' }), base)).toBe(true)

    expect(fullscreenKeyAction(keyEvent({ key: 'f', code: 'KeyF' }), { ...base, hasMedia: false })).toBeNull()
    expect(fullscreenKeyAction(keyEvent({ key: 'f', code: 'KeyF' }), { ...base, typing: true })).toBeNull()
    expect(fullscreenKeyAction(keyEvent({ key: 'f', code: 'KeyF', ctrlKey: true }), base)).toBeNull()
    expect(fullscreenKeyAction(keyEvent({ key: 'f', code: 'KeyF', altKey: true }), base)).toBeNull()
    expect(fullscreenKeyAction(keyEvent({ key: 'f', code: 'KeyF', metaKey: true }), base)).toBeNull()
    expect(fullscreenKeyAction(keyEvent({ key: 'f', code: 'KeyF', repeat: true }), base)).toBeNull()
    expect(fullscreenKeyAction(keyEvent({ key: 'Escape', code: 'Escape' }), base)).toBeNull()
    expect(fullscreenKeyAction(keyEvent({ key: 'Enter', code: 'Enter' }), base)).toBeNull()
  })

  it('exits fullscreen on Escape, F/ㄹ, and Enter outside controls', () => {
    const base = { fullscreen: true, hasMedia: true, typing: false, onControl: false }
    expect(fullscreenKeyAction(keyEvent({ key: 'Escape', code: 'Escape' }), { ...base, typing: true, onControl: true })).toBe(false)
    expect(fullscreenKeyAction(keyEvent({ key: 'f', code: 'KeyF' }), { ...base, onControl: true })).toBe(false)
    expect(fullscreenKeyAction(keyEvent({ key: 'F', code: 'KeyF', shiftKey: true }), { ...base, onControl: true })).toBe(false)
    expect(fullscreenKeyAction(keyEvent({ key: 'ㄹ', code: 'KeyF' }), { ...base, onControl: true })).toBe(false)
    expect(fullscreenKeyAction(keyEvent({ key: 'Enter', code: 'Enter' }), base)).toBe(false)

    expect(fullscreenKeyAction(keyEvent({ key: 'Enter', code: 'Enter' }), { ...base, onControl: true })).toBeNull()
    expect(fullscreenKeyAction(keyEvent({ key: 'Enter', code: 'Enter', ctrlKey: true }), base)).toBeNull()
    expect(fullscreenKeyAction(keyEvent({ key: 'Enter', code: 'Enter', shiftKey: true }), base)).toBeNull()
    expect(fullscreenKeyAction(keyEvent({ key: 'Escape', code: 'Escape', repeat: true }), base)).toBeNull()
    expect(fullscreenKeyAction(keyEvent({ key: ' ', code: 'Space' }), base)).toBeNull()
    expect(fullscreenKeyAction(keyEvent({ key: 'ArrowLeft', code: 'ArrowLeft' }), base)).toBeNull()
    expect(fullscreenKeyAction(keyEvent({ key: 'ArrowRight', code: 'ArrowRight' }), base)).toBeNull()
  })
})
