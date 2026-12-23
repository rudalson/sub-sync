/**
 * Pointer-driven light for the glass look.
 *
 * Each `.glass` surface gets `--mx`/`--my` (the pointer in its own pixels) so its spotlight and
 * lit edge follow the cursor, and each `[data-parallax]` scene gets `--px`/`--py` (-1..1 from its
 * centre) for depth. The properties are registered as non-inheriting in styles.css, so a pointer
 * move restyles a handful of elements instead of the whole tree, and one frame does all the work.
 * Nothing moves when the system asks for reduced motion.
 */

const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches

export function installMotion(): () => void {
  if (typeof window === 'undefined' || reducedMotion()) return () => {}
  let frame = 0
  let pointer: { x: number; y: number } | null = null

  const paint = () => {
    frame = 0
    if (!pointer) return
    const { x, y } = pointer
    for (const element of document.querySelectorAll<HTMLElement>('.glass')) {
      const box = element.getBoundingClientRect()
      element.style.setProperty('--mx', `${x - box.left}px`)
      element.style.setProperty('--my', `${y - box.top}px`)
    }
    for (const element of document.querySelectorAll<HTMLElement>('[data-parallax]')) {
      const box = element.getBoundingClientRect()
      if (!box.width || !box.height) continue
      const px = Math.max(-1, Math.min(1, ((x - box.left) / box.width) * 2 - 1))
      const py = Math.max(-1, Math.min(1, ((y - box.top) / box.height) * 2 - 1))
      element.style.setProperty('--px', px.toFixed(3))
      element.style.setProperty('--py', py.toFixed(3))
    }
  }
  const schedule = () => { if (!frame) frame = requestAnimationFrame(paint) }
  const onMove = (event: PointerEvent) => {
    pointer = { x: event.clientX, y: event.clientY }
    schedule()
  }
  const onLeave = () => {
    pointer = null
    // Park the light far away so every edge goes dark, and let parallax scenes settle back.
    for (const element of document.querySelectorAll<HTMLElement>('.glass')) {
      element.style.setProperty('--mx', '-9999px')
      element.style.setProperty('--my', '-9999px')
    }
    for (const element of document.querySelectorAll<HTMLElement>('[data-parallax]')) {
      element.style.setProperty('--px', '0')
      element.style.setProperty('--py', '0')
    }
  }

  window.addEventListener('pointermove', onMove, { passive: true })
  document.documentElement.addEventListener('pointerleave', onLeave)
  return () => {
    if (frame) cancelAnimationFrame(frame)
    window.removeEventListener('pointermove', onMove)
    document.documentElement.removeEventListener('pointerleave', onLeave)
  }
}
