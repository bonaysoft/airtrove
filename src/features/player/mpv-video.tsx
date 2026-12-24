import { useAttachMedia, useComposedRefs, useMediaInstance } from '@videojs/react'
import { forwardRef, useEffect, useRef, type VideoHTMLAttributes } from 'react'
import { MpvMedia } from './mpv-media'

interface MpvVideoProps extends Omit<VideoHTMLAttributes<HTMLVideoElement>, 'src' | 'autoPlay'> {
  src: string
  audioStream?: number
  subtitleStream?: number
}

const CLEAR_PAGE = 'mpv-video'

export const MpvVideo = forwardRef<HTMLVideoElement, MpvVideoProps>(function MpvVideo(
  { src, audioStream = 1, subtitleStream = -1, children, ...props },
  ref,
) {
  const media = useMediaInstance(MpvMedia)
  const attachRef = useAttachMedia<HTMLVideoElement>(media)
  const elementRef = useRef<HTMLVideoElement>(null)
  const composedRef = useComposedRefs(ref, attachRef, elementRef)

  useEffect(() => {
    media.src = src
  }, [media, src])

  useEffect(() => {
    media.audioStream = audioStream
  }, [media, audioStream])

  useEffect(() => {
    media.subtitleStream = subtitleStream
  }, [media, subtitleStream])

  useEffect(() => {
    const element = elementRef.current
    if (!element) return
    const root = document.documentElement.classList
    const show = () => root.add(CLEAR_PAGE)
    const cover = () => root.remove(CLEAR_PAGE)
    element.addEventListener('playing', show)
    element.addEventListener('emptied', cover)
    return () => {
      element.removeEventListener('playing', show)
      element.removeEventListener('emptied', cover)
      cover()
    }
  }, [])

  return (
    <video ref={composedRef} {...props}>
      {children}
    </video>
  )
})
