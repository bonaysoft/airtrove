import { type ReactNode, useEffect, useState } from 'react'
import { useMediaQuery } from '@/shared/lib/hooks/use-media-query'
import { cn } from '@/shared/lib/utils'

type LockableOrientation = ScreenOrientation & { lock?: (orientation: 'landscape') => Promise<void> }

export interface PhoneTurn {
  turned: boolean
  sideways: boolean
  toggle: (() => void) | null
}

export function usePhoneTurn(fullscreen = false): PhoneTurn {
  const phone = useMediaQuery('(pointer: coarse) and ((width <= 600px) or (height <= 600px))')
  const upright = useMediaQuery('(orientation: portrait)')
  const [sideways, setSideways] = useState(true)
  const [locked, setLocked] = useState(false)

  // biome-ignore lint/correctness/useExhaustiveDependencies: a browser may allow the lock only in full screen, so entering it asks again
  useEffect(() => {
    if (!phone || !sideways) return
    const orientation = window.screen.orientation as LockableOrientation | undefined
    if (!orientation?.lock) return
    let left = false
    orientation.lock('landscape').then(
      () => {
        if (!left) setLocked(true)
      },
      () => undefined,
    )
    return () => {
      left = true
      setLocked(false)
      orientation.unlock()
    }
  }, [phone, sideways, fullscreen])

  return {
    turned: phone && upright && sideways && !fullscreen,
    sideways,
    toggle: phone && (upright || locked) && !(fullscreen && !locked) ? () => setSideways((value) => !value) : null,
  }
}

export function PlayerStage({ children }: { children: ReactNode }) {
  return (
    <div className="fixed inset-0 z-50 overflow-hidden bg-shade [container-type:size] [html.mpv-video_&]:bg-transparent">
      {children}
    </div>
  )
}

export function playerFrameClassName(turned: boolean): string {
  return cn(
    'absolute overflow-hidden text-ink [container-type:size]',
    turned
      ? 'top-0 left-full h-[100cqw] w-[100cqh] origin-top-left rotate-90 [--inset-b:var(--safe-left)] [--inset-l:var(--safe-top)] [--inset-r:var(--safe-bottom)] [--inset-t:var(--safe-right)]'
      : 'inset-0 [--inset-b:var(--safe-bottom)] [--inset-l:var(--safe-left)] [--inset-r:var(--safe-right)] [--inset-t:var(--safe-top)]',
  )
}
