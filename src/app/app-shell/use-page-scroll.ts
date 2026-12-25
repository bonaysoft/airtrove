import { type RefObject, useEffect, useLayoutEffect, useRef } from 'react'
import { useLocation, useNavigationType } from 'react-router'

export function usePageScroll(page: RefObject<HTMLElement | null>) {
  const location = useLocation()
  const navigationType = useNavigationType()
  const positions = useRef(new Map<string, number>())
  const shown = useRef(location.key)

  useEffect(() => {
    const node = page.current
    if (!node) return
    const remember = () => positions.current.set(shown.current, node.scrollTop)
    node.addEventListener('scroll', remember, { passive: true })
    return () => node.removeEventListener('scroll', remember)
  }, [page])

  useLayoutEffect(() => {
    const node = page.current
    if (!node) return
    if (document.activeElement === document.body) node.focus({ preventScroll: true })
    if (shown.current === location.key) return
    shown.current = location.key
    if ((location.state as { keepScroll?: boolean } | null)?.keepScroll) return
    if (navigationType !== 'POP') {
      node.scrollTop = 0
      return
    }
    return restore(node, positions.current.get(location.key) ?? 0)
  }, [page, location.key, location.state, navigationType])
}

function restore(node: HTMLElement, top: number) {
  const observer = new ResizeObserver(apply)
  const stop = () => {
    observer.disconnect()
    for (const type of ['wheel', 'touchstart', 'keydown']) node.removeEventListener(type, stop)
  }
  function apply() {
    node.scrollTop = top
    if (node.scrollHeight - node.clientHeight >= top) stop()
  }
  for (const type of ['wheel', 'touchstart', 'keydown']) node.addEventListener(type, stop, { passive: true })
  if (node.firstElementChild) observer.observe(node.firstElementChild)
  apply()
  return stop
}
