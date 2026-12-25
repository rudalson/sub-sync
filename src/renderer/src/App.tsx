import { useEffect } from 'react'
import { Dialogs } from './components/Dialogs'
import { Workspace } from './components/Workspace'
import { Toolbar } from './components/Toolbar'
import { Feedback } from './components/Feedback'
import { installMotion } from './motion'
import { fullscreenKeyAction, seekBy, setFullscreen, togglePlay, usePlayback } from './player'
import { useStore } from './store'

function isTyping(target: EventTarget | null): boolean {
  // The seek bar has no Space behaviour of its own, so it must not swallow the playback shortcuts.
  return target instanceof Element && target.closest('textarea, input:not([type="range"]), select, [contenteditable="true"]') !== null
}

/**
 * A mouse-clicked button would keep focus, and Space would then press it again (reopening a file picker)
 * instead of playing. Keyboard focus is left alone so buttons stay operable from the keyboard.
 */
function keepFocusOffClickedButtons(event: MouseEvent) {
  if (event.button !== 0 || !(event.target instanceof Element)) return
  if (!event.target.closest('button, summary') || event.target.closest('dialog')) return
  event.preventDefault()
  if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
}

export function App() {
  const fullscreen = usePlayback((state) => state.fullscreen)
  const media = useStore((state) => state.media)
  const dialog = useStore((state) => state.dialog)
  const job = useStore((state) => state.job)
  const pipeline = useStore((state) => state.pipeline)

  useEffect(() => {
    if (fullscreen && (!media || dialog || job || pipeline)) void setFullscreen(false)
  }, [fullscreen, media, dialog, job, pipeline])

  useEffect(() => {
    void useStore.getState().init()
    let closing = false
    const unsubscribeClose = window.api.onCloseRequested(() => {
      if (closing) return
      closing = true
      void useStore.getState().closeWindow().finally(() => { closing = false })
    })
    const onKeyDown = (event: KeyboardEvent) => {
      const store = useStore.getState()
      const key = event.key.toLowerCase()
      if (event.defaultPrevented || store.job || store.dialog || store.pipeline) return
      if (event.ctrlKey && key === 's') {
        event.preventDefault()
        if (event.altKey) void store.saveSrt(event.shiftKey)
        else void store.saveProject(event.shiftKey)
        return
      }
      if (event.ctrlKey && key === 'o') {
        event.preventDefault()
        if (usePlayback.getState().fullscreen) void setFullscreen(false)
        void store.openProject()
        return
      }
      const isFullscreen = usePlayback.getState().fullscreen
      const typing = isTyping(event.target)
      const onControl = event.target instanceof Element && event.target.closest('button, a, summary, select, [role="button"]') !== null
      const nextFullscreen = fullscreenKeyAction(event, { fullscreen: isFullscreen, hasMedia: store.media !== null, typing, onControl })
      if (nextFullscreen !== null) {
        event.preventDefault()
        void setFullscreen(nextFullscreen)
        return
      }
      if (typing) return
      if (!isFullscreen && event.ctrlKey && key === 'z') {
        event.preventDefault()
        if (event.shiftKey) store.redo()
        else store.undo()
      } else if (!isFullscreen && event.ctrlKey && key === 'y') {
        event.preventDefault()
        store.redo()
      } else if (event.target instanceof Element && event.target.closest('button, a, summary, [role="button"]')) {
        return
      } else if (event.code === 'Space') {
        event.preventDefault()
        togglePlay()
      } else if (event.key === 'ArrowLeft') {
        event.preventDefault()
        seekBy(-1)
      } else if (event.key === 'ArrowRight') {
        event.preventDefault()
        seekBy(1)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('mousedown', keepFocusOffClickedButtons)
    const uninstallMotion = installMotion()
    return () => {
      uninstallMotion()
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('mousedown', keepFocusOffClickedButtons)
      unsubscribeClose()
    }
  }, [])

  return (
    <div className="app">
      {/* Slow warm light drifting behind the glass panels */}
      <div className="ambient" aria-hidden="true"><span /><span /><span /></div>
      <Toolbar />
      <Workspace />
      <footer className="status-bar glass" aria-label="단축키 안내" inert={fullscreen}>
        <span><kbd>Space</kbd> 재생·일시정지</span>
        <span><kbd>←</kbd><kbd>→</kbd> 1초 이동</span>
        <span><kbd>F</kbd> 전체화면</span>
        <span><kbd>Ctrl+S</kbd> 프로젝트 저장</span>
        <span className="status-tip">경계 조절 <kbd>←</kbd><kbd>→</kbd> 0.01초 · <kbd>Shift</kbd> 0.1초</span>
      </footer>

      <Feedback />
      <Dialogs />
    </div>
  )
}
