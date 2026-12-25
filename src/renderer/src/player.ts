import { create } from 'zustand'
import type { Clip, Word } from '../../shared/types'

interface Playback {
  time: number
  duration: number
  playing: boolean
  rate: number
  fullscreen: boolean
}

export const usePlayback = create<Playback>(() => ({ time: 0, duration: 0, playing: false, rate: 1, fullscreen: false }))

let video: HTMLVideoElement | null = null
let frame = 0
let pendingPlayback: { time: number; rate: number } | null = null
let fullscreenRequest = 0

function tick() {
  syncTime()
  if (video && !video.paused && !video.ended) frame = requestAnimationFrame(tick)
}

function syncTime() {
  if (video && !pendingPlayback && video.currentTime !== usePlayback.getState().time) {
    usePlayback.setState({ time: video.currentTime })
  }
}
function startClock() {
  cancelAnimationFrame(frame)
  tick()
}
function stopClock() {
  cancelAnimationFrame(frame)
  syncTime()
}
export function attachVideo(element: HTMLVideoElement | null) {
  video?.removeEventListener('play', startClock)
  video?.removeEventListener('pause', stopClock)
  video?.removeEventListener('seeked', syncTime)
  video = element
  cancelAnimationFrame(frame)
  if (element) {
    element.addEventListener('play', startClock)
    element.addEventListener('pause', stopClock)
    element.addEventListener('seeked', syncTime)
    if (!element.paused) startClock()
  }
}

/** Hold the saved position until the new video's metadata is available, including reopening the same video. */
export function restorePlayback(playback: { time: number; rate: number }, duration: number) {
  video?.pause()
  pendingPlayback = { time: Math.min(playback.time, duration), rate: playback.rate }
  usePlayback.setState({ ...pendingPlayback, duration, playing: false })
}

export function videoLoaded(element: HTMLVideoElement) {
  const playback = pendingPlayback ?? { time: 0, rate: usePlayback.getState().rate }
  pendingPlayback = null
  element.currentTime = Math.min(playback.time, element.duration)
  element.playbackRate = playback.rate
  usePlayback.setState({ time: element.currentTime, duration: element.duration, rate: element.playbackRate, playing: false })
}

export function seek(time: number) {
  if (!video) return
  video.currentTime = Math.max(0, time)
  usePlayback.setState({ time: video.currentTime })
}

export function seekBy(delta: number) {
  if (video) seek(video.currentTime + delta)
}

export function togglePlay() {
  if (!video) return
  if (video.paused) void video.play()
  else video.pause()
}

export function setRate(rate: number) {
  if (video) video.playbackRate = rate
  usePlayback.setState({ rate })
}

export interface FullscreenKeyEvent {
  key: string
  code: string
  ctrlKey: boolean
  altKey: boolean
  metaKey: boolean
  shiftKey: boolean
  repeat: boolean
}

export function isFullscreenToggleKey(event: FullscreenKeyEvent): boolean {
  if (event.repeat || event.ctrlKey || event.altKey || event.metaKey) return false
  const key = event.key.toLowerCase()
  return key === 'f' || (event.code === 'KeyF' && (key === 'ㄹ' || key === 'process'))
}

export function fullscreenKeyAction(
  event: FullscreenKeyEvent,
  state: { fullscreen: boolean; hasMedia: boolean; typing: boolean; onControl: boolean }
): boolean | null {
  if (event.repeat) return null
  if (state.fullscreen) {
    if (event.key === 'Escape') return false
    if (isFullscreenToggleKey(event)) return false
    if (event.key === 'Enter' && !event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey && !state.onControl) return false
    return null
  }
  if (!state.hasMedia || state.typing) return null
  return isFullscreenToggleKey(event) ? true : null
}

export async function setFullscreen(fullscreen: boolean): Promise<void> {
  if (usePlayback.getState().fullscreen === fullscreen) return
  const request = ++fullscreenRequest
  usePlayback.setState({ fullscreen })
  if (fullscreen && typeof document !== 'undefined' && document.activeElement instanceof HTMLElement) {
    document.activeElement.blur()
  }
  try {
    await (typeof window !== 'undefined' ? window.api?.setFullscreen?.(fullscreen) : undefined)
  } catch {
    if (fullscreenRequest === request) usePlayback.setState({ fullscreen: !fullscreen })
  }
}

export function toggleFullscreen(): Promise<void> {
  return setFullscreen(!usePlayback.getState().fullscreen)
}

/** Index of the clip on screen at `time`, or -1 during a pause between clips. */
export function clipIndexAt(clips: Clip[], time: number): number {
  let low = 0
  let high = clips.length - 1
  while (low <= high) {
    const middle = (low + high) >> 1
    if (time < clips[middle].start) high = middle - 1
    else if (time >= clips[middle].end) low = middle + 1
    else return middle
  }
  return -1
}

export function wordIndexAt(words: Word[], time: number): number {
  return words.findIndex((word) => time >= word.start && time < word.end)
}

export function formatClock(time: number): string {
  const total = Math.max(0, Math.floor(time))
  const h = Math.floor(total / 3600)
  const m = Math.floor(total / 60) % 60
  const s = total % 60
  const pad = (value: number) => String(value).padStart(2, '0')
  return h > 0 ? `${pad(h)}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`
}

/** Millisecond precision, carrying rounding into the next second/minute/hour. */
export function formatTimecode(time: number): string {
  const milliseconds = Number.isFinite(time) ? Math.max(0, Math.round(time * 1000)) : 0
  return formatClock(Math.floor(milliseconds / 1000)) + '.' + String(milliseconds % 1000).padStart(3, '0')
}
