import type { Clip } from '../../shared/types'

export const DEFAULT_VIDEO_RATIO = 0.58
export const DIVIDER_WIDTH = 10
export const WORKSPACE_RATIO_KEY = 'sub-sync.workspace.video-ratio.v1'

export function workspaceLimits(width: number): { min: number; max: number } {
  if (!Number.isFinite(width) || width <= 0) return { min: 0.3, max: 0.75 }
  const available = Math.max(1, width - DIVIDER_WIDTH)
  if (available < 760) return { min: 360 / 760, max: 360 / 760 }
  return {
    min: Math.max(0.3, 360 / available),
    max: Math.min(0.75, 1 - 400 / available)
  }
}

export function clampVideoRatio(value: number, width = 0): number {
  const { min, max } = workspaceLimits(width)
  return Math.min(max, Math.max(min, Number.isFinite(value) ? value : DEFAULT_VIDEO_RATIO))
}

export function videoRatioAt(clientX: number, left: number, width: number, dividerOffset: number): number {
  return clampVideoRatio((clientX - left - dividerOffset) / Math.max(1, width - DIVIDER_WIDTH), width)
}

export function loadVideoRatio(): number {
  try {
    const saved = window.localStorage.getItem(WORKSPACE_RATIO_KEY)
    return saved?.trim() ? clampVideoRatio(Number(saved)) : DEFAULT_VIDEO_RATIO
  } catch {
    return DEFAULT_VIDEO_RATIO
  }
}

export function saveVideoRatio(ratio: number): void {
  try {
    window.localStorage.setItem(WORKSPACE_RATIO_KEY, String(clampVideoRatio(ratio)))
  } catch {
    // Resizing remains available when browser storage is unavailable.
  }
}

export function shouldFollowClipScroll(follow: boolean, activeId: string | null, fullscreen: boolean): boolean {
  return follow && !fullscreen && activeId !== null
}

export function shouldAdjustClipScroll(
  item: { start: number; end: number },
  scrollOffset: number,
  scrollDirection: 'forward' | 'backward' | null
): boolean {
  if (scrollDirection === 'backward') return false
  return item.end <= scrollOffset
}

const CARD_CHROME = 118
const CHIP_ROW_HEIGHT = 25
const CHIP_ROW_GAP = 4
const CHIP_COL_GAP = 6
const SILENCE_GAP = 0.25
const SILENCE_CHIP_WIDTH = 34
const TEXT_LINE_HEIGHT = 24

export function estimateClipHeight(clip: Pick<Clip, 'text' | 'words'>, containerWidth = 560): number {
  const safeWidth = Number.isFinite(containerWidth) && containerWidth > 0 ? containerWidth : 560
  const innerWidth = Math.max(200, safeWidth - 64)

  let chipRows = 1
  if (clip.words.length > 0) {
    let rowWidth = 0
    const placeChip = (width: number) => {
      const needed = rowWidth === 0 ? width : CHIP_COL_GAP + width
      if (rowWidth > 0 && rowWidth + needed > innerWidth) {
        chipRows += 1
        rowWidth = width
      } else {
        rowWidth += needed
      }
    }
    clip.words.forEach((word, index) => {
      placeChip(Math.max(34, word.text.length * 7.5 + 16))
      const next = clip.words[index + 1]
      if (next && next.start - word.end >= SILENCE_GAP) placeChip(SILENCE_CHIP_WIDTH)
    })
  }
  const chipsHeight = chipRows * CHIP_ROW_HEIGHT + (chipRows - 1) * CHIP_ROW_GAP

  const textWidth = Math.max(160, innerWidth - 24)
  let textLines = 0
  for (const line of clip.text.split('\n')) {
    let lineWidth = 0
    for (let i = 0; i < line.length; i++) {
      lineWidth += line.charCodeAt(i) > 0x7f ? 16 : 8.5
    }
    textLines += Math.max(1, Math.ceil(lineWidth / textWidth))
  }
  const textHeight = Math.max(TEXT_LINE_HEIGHT, textLines * TEXT_LINE_HEIGHT)

  return Math.round(CARD_CHROME + chipsHeight + textHeight)
}
