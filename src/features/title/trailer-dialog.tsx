import type { MediaDetails, MediaVideo } from '@shared/types/metadata'
import { ExternalLink } from 'lucide-react'
import { cn } from '@/shared/lib/utils'
import { buttonVariants } from '@/shared/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/shared/ui/dialog'

export function getPrimaryTrailer(media: MediaDetails) {
  return (
    media.videos.find(
      (video) => video.site.toLowerCase() === 'youtube' && video.type === 'Trailer' && video.official,
    ) ??
    media.videos.find((video) => video.type === 'Trailer') ??
    media.videos[0]
  )
}

export function VideoPlayerDialog({ video, onClose }: { video: MediaVideo | null; onClose: () => void }) {
  const embedUrl = video ? getVideoEmbedUrl(video) : null

  return (
    <Dialog open={Boolean(video)} onOpenChange={(open) => (!open ? onClose() : undefined)}>
      <DialogContent className="max-w-5xl gap-3 overflow-hidden p-3 sm:max-w-5xl">
        {video ? (
          <>
            <DialogHeader className="px-1">
              <DialogTitle className="pr-8">{video.name}</DialogTitle>
              <DialogDescription>
                {video.site} / {video.type}
              </DialogDescription>
            </DialogHeader>
            {embedUrl ? (
              <iframe
                title={video.name}
                src={embedUrl}
                data-theme="dark"
                className="aspect-video w-full rounded-lg bg-shade"
                allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
                allowFullScreen
              />
            ) : (
              <div className="flex aspect-video flex-col items-center justify-center gap-3 rounded-lg bg-muted p-6 text-center">
                <p className="text-muted-foreground text-sm">{video.name}</p>
                <a
                  href={video.url}
                  target="_blank"
                  rel="noreferrer"
                  className={cn(buttonVariants({ variant: 'secondary' }), 'rounded-full')}
                >
                  <ExternalLink />
                  {video.site}
                </a>
              </div>
            )}
          </>
        ) : null}
      </DialogContent>
    </Dialog>
  )
}

function getVideoEmbedUrl(video: MediaVideo): string | null {
  const site = video.site.toLowerCase()
  if (site === 'youtube') return `https://www.youtube.com/embed/${encodeURIComponent(video.key)}?autoplay=1`
  if (site === 'vimeo') return `https://player.vimeo.com/video/${encodeURIComponent(video.key)}?autoplay=1`
  return null
}
