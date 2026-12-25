import { useEffect } from 'react'

const TAP_TRAVEL = 10
const CLICK_AFTER_TOUCH_MS = 500

export function useSwipeGuard() {
  useEffect(() => {
    let start = { x: 0, y: 0 }
    let swiped = false
    let endedAt = Number.NEGATIVE_INFINITY

    const onStart = (event: TouchEvent) => {
      const touch = event.touches[0]
      start = { x: touch.clientX, y: touch.clientY }
      swiped = false
    }
    const onMove = (event: TouchEvent) => {
      const touch = event.touches[0]
      if (Math.hypot(touch.clientX - start.x, touch.clientY - start.y) > TAP_TRAVEL) swiped = true
    }
    const onEnd = (event: TouchEvent) => {
      endedAt = event.timeStamp
    }
    const onClick = (event: MouseEvent) => {
      if (!swiped || event.detail === 0 || event.timeStamp - endedAt > CLICK_AFTER_TOUCH_MS) return
      event.preventDefault()
      event.stopPropagation()
    }

    const abort = new AbortController()
    const watch = { capture: true, passive: true, signal: abort.signal }
    window.addEventListener('touchstart', onStart, watch)
    window.addEventListener('touchmove', onMove, watch)
    window.addEventListener('touchend', onEnd, watch)
    window.addEventListener('click', onClick, { capture: true, signal: abort.signal })
    return () => abort.abort()
  }, [])
}
