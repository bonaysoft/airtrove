import { RotateCw, Star, X } from 'lucide-react'
import { type CSSProperties, type PointerEvent, useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { BrandMark } from '@/app/app-shell/app-sidebar'
import { licenseCertificateImageUrl } from '@/shared/api'
import { cn } from '@/shared/lib/utils'

const EXIT_DURATION_MS = 280

export interface CertificateCardModalProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  edition: string
  licenseId: string
  certificateImageSha256: string
  accountName?: string | null
}

export function CertificateCardModal({
  open,
  onOpenChange,
  edition,
  licenseId,
  certificateImageSha256,
  accountName,
}: CertificateCardModalProps) {
  const { t } = useTranslation()
  const [rendered, setRendered] = useState(open)
  const [closing, setClosing] = useState(false)
  const [flipped, setFlipped] = useState(false)
  const [tilting, setTilting] = useState(false)
  const [tilt, setTilt] = useState({ x: 0, y: 0, glareX: 50, glareY: 20 })
  const [status, setStatus] = useState<'loading' | 'loaded' | 'error'>('loading')
  const [attempt, setAttempt] = useState(0)
  const closeTimer = useRef<number | null>(null)
  const closeButtonRef = useRef<HTMLButtonElement | null>(null)

  const clearCloseTimer = useCallback(() => {
    if (closeTimer.current !== null) {
      window.clearTimeout(closeTimer.current)
      closeTimer.current = null
    }
  }, [])

  const requestClose = useCallback(() => {
    if (closing) return
    setClosing(true)
    setTilting(false)
    setTilt({ x: 0, y: 0, glareX: 50, glareY: 20 })
    clearCloseTimer()
    closeTimer.current = window.setTimeout(() => {
      closeTimer.current = null
      setClosing(false)
      setRendered(false)
      onOpenChange(false)
    }, EXIT_DURATION_MS)
  }, [clearCloseTimer, closing, onOpenChange])

  useEffect(() => {
    if (open) {
      clearCloseTimer()
      setClosing(false)
      setRendered(true)
      setFlipped(false)
      setTilting(false)
      setTilt({ x: 0, y: 0, glareX: 50, glareY: 20 })
      setStatus('loading')
      return
    }
    setRendered(false)
    setClosing(false)
  }, [clearCloseTimer, open])

  useEffect(() => () => clearCloseTimer(), [clearCloseTimer])

  useEffect(() => {
    if (!rendered) return
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        requestClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    closeButtonRef.current?.focus({ preventScroll: true })
    return () => {
      document.body.style.overflow = previousOverflow
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [rendered, requestClose])

  if (!rendered) return null

  const imageSrc = `${licenseCertificateImageUrl(certificateImageSha256)}${attempt > 0 ? `&r=${attempt}` : ''}`
  const editionLabel = edition.toUpperCase()

  function handlePointerMove(event: PointerEvent<HTMLDivElement>) {
    if (closing || event.pointerType !== 'mouse') return
    const rect = event.currentTarget.getBoundingClientRect()
    const px = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width))
    const py = Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height))
    setTilting(true)
    setTilt({
      x: (0.5 - py) * 16,
      y: (px - 0.5) * 18,
      glareX: Math.round(px * 100),
      glareY: Math.round(py * 100),
    })
  }

  function handlePointerLeave() {
    setTilting(false)
    setTilt({ x: 0, y: 0, glareX: 50, glareY: 20 })
  }

  const cardStyle = {
    '--tilt-x': `${tilt.x.toFixed(2)}deg`,
    '--tilt-y': `${tilt.y.toFixed(2)}deg`,
    '--flip-y': flipped ? '180deg' : '0deg',
    '--glare-x': `${tilt.glareX}%`,
    '--glare-y': `${tilt.glareY}%`,
  } as CSSProperties

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label={t('siteCertificateDialogLabel')}
      data-closing={closing || undefined}
      className="cert-backdrop fixed inset-0 z-50 flex flex-col items-center justify-center p-4 sm:p-8"
    >
      <button
        type="button"
        tabIndex={-1}
        aria-hidden="true"
        className="absolute inset-0 cursor-default"
        onClick={requestClose}
      />
      <div className="cert-stage relative z-10 flex w-full max-w-[380px] flex-col items-center gap-5">
        <div
          data-closing={closing || undefined}
          className="cert-flyout w-full max-w-[360px]"
          onPointerMove={handlePointerMove}
          onPointerLeave={handlePointerLeave}
        >
          <div
            data-tilting={tilting || undefined}
            style={cardStyle}
            className="cert-card-body relative aspect-[18/25] w-full select-none"
          >
            <div className="cert-card-face absolute inset-0">
              <div className="relative h-full w-full overflow-hidden rounded-[17px] bg-ground-raise">
                {status === 'loading' ? (
                  <div aria-hidden="true" className="absolute inset-0 animate-pulse bg-glass-hover" />
                ) : null}

                {status === 'error' ? (
                  <div className="flex h-full flex-col items-center justify-center gap-3 bg-ground-raise px-6 text-center">
                    <p className="text-[13.5px] text-ink-2 leading-relaxed">{t('siteCertificateLoadFailed')}</p>
                    <button
                      type="button"
                      className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-line bg-glass px-3.5 font-semibold text-[12.5px] text-ink transition-colors hover:bg-glass-hover"
                      onClick={() => {
                        setStatus('loading')
                        setAttempt((count) => count + 1)
                      }}
                    >
                      {t('siteCertificateRetry')}
                    </button>
                  </div>
                ) : (
                  <img
                    src={imageSrc}
                    alt={t('siteCertificateAlt', { edition: editionLabel })}
                    width={360}
                    height={500}
                    draggable={false}
                    onLoad={() => setStatus('loaded')}
                    onError={() => setStatus('error')}
                    className={cn(
                      'h-full w-full object-contain transition-opacity duration-300',
                      status === 'loaded' ? 'opacity-100' : 'opacity-0',
                    )}
                  />
                )}

                <div
                  aria-hidden="true"
                  className={cn(
                    'cert-card-glare pointer-events-none absolute inset-0 rounded-[17px]',
                    tilting ? 'opacity-100' : 'opacity-0',
                  )}
                />
                <div
                  aria-hidden="true"
                  className="cert-card-sheen pointer-events-none absolute inset-0 rounded-[17px]"
                />
              </div>
            </div>

            <div aria-hidden={!flipped} className="cert-card-face cert-card-back absolute inset-0">
              <div className="relative flex h-full w-full flex-col items-center justify-between overflow-hidden rounded-[17px] bg-ground px-7 py-8 text-center">
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-3 rounded-[11px] border border-pro/25"
                />
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-[17px] rounded-[8px] border border-pro/12"
                />
                <span className="relative z-10 inline-flex items-center gap-1.5 font-semibold text-[10px] text-pro/80 uppercase tracking-[0.26em]">
                  <Star className="size-2.5 fill-current" aria-hidden="true" />
                  Airtrove
                  <Star className="size-2.5 fill-current" aria-hidden="true" />
                </span>

                <div className="relative z-10 flex flex-col items-center gap-4">
                  <div className="flex size-24 items-center justify-center rounded-full border border-pro/35 bg-pro/10 shadow-[0_0_40px_color-mix(in_srgb,var(--pro)_26%,transparent)]">
                    <BrandMark className="size-12" />
                  </div>
                  <div className="space-y-1">
                    <p className="font-bold text-[15px] text-ink tracking-[0.18em]">{`AIRTROVE ${editionLabel}`}</p>
                    <p className="font-medium text-[11px] text-ink-3 uppercase tracking-[0.22em]">
                      {t('siteCertificateDialogLabel')}
                    </p>
                  </div>
                </div>

                <div className="relative z-10 space-y-1 text-[11px] text-ink-3">
                  {accountName ? <p className="font-medium text-ink-2">{accountName}</p> : null}
                  <p className="font-mono text-[10.5px] tracking-[0.08em] opacity-75">{licenseId}</p>
                </div>
              </div>
            </div>
          </div>
        </div>

        <div data-closing={closing || undefined} className="cert-controls flex items-center gap-2">
          <button
            type="button"
            className="inline-flex h-9 items-center gap-1.5 rounded-full border border-line bg-ground-raise/90 px-4 font-semibold text-[12.5px] text-ink-2 backdrop-blur-md transition-colors hover:border-pro/40 hover:text-ink"
            onClick={() => setFlipped((value) => !value)}
          >
            <RotateCw className="size-3.5" aria-hidden="true" />
            {t('siteCertificateFlip')}
          </button>
          <button
            ref={closeButtonRef}
            type="button"
            aria-label={t('siteCertificateClose')}
            className="inline-flex size-9 items-center justify-center rounded-full border border-line bg-ground-raise/90 text-ink-2 backdrop-blur-md transition-colors hover:border-line hover:text-ink"
            onClick={requestClose}
          >
            <X className="size-4" aria-hidden="true" />
          </button>
        </div>
      </div>
    </div>,
    document.body,
  )
}
