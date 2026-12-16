import type { MusicSourceSummary } from '@shared/types/acquisition'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { LoaderCircle } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { deleteMusicSourceProxy, getMusicSourceProxy, replaceMusicSourceProxy } from '@/lib/api'
import { queryKeys } from '@/lib/query-keys'

const PROXY_ADDRESS = /^(http|socks5):\/\/\S+$/

export function MusicSourceProxyDialog({ item, title }: { item: MusicSourceSummary; title: string }) {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const [open, setOpen] = useState(false)
  const [url, setUrl] = useState('')
  const current = useQuery({
    queryKey: queryKeys.musicSourceProxy(item.id),
    queryFn: () => getMusicSourceProxy(item.id),
    enabled: open,
  })
  const save = useMutation({
    mutationFn: async (next: string | null) => {
      if (next === null) await deleteMusicSourceProxy(item.id)
      else await replaceMusicSourceProxy(item.id, next)
    },
    onSuccess: async (_saved, next) => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.musicSourceProxy(item.id) })
      await queryClient.invalidateQueries({ queryKey: queryKeys.musicSources, exact: true })
      setUrl('')
      setOpen(false)
      toast.success(t(next === null ? 'musicSourceProxyCleared' : 'musicSourceProxySaved'))
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : t('musicSourceUpdateFailed')),
  })
  const proxy = current.data
  const invalid = url.trim() !== '' && !PROXY_ADDRESS.test(url.trim())

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger render={<Button type="button" variant="outline" size="sm" />}>
        {t('musicSourceProxy')}
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('musicSourceProxyOf', { name: title })}</DialogTitle>
          <DialogDescription>{t('musicSourceProxyDescription')}</DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-4"
          onSubmit={(event) => {
            event.preventDefault()
            if (!invalid && url.trim()) save.mutate(url.trim())
          }}
        >
          <p className="text-ink-3 text-sm">
            {current.isLoading ? (
              <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
            ) : proxy?.url ? (
              t(proxy.authenticated ? 'musicSourceProxyCurrentAuthenticated' : 'musicSourceProxyCurrent', {
                url: proxy.url,
              })
            ) : (
              t('musicSourceProxyNone')
            )}
          </p>
          <label htmlFor={`music-source-proxy-${item.id}`} className="grid gap-2 text-sm">
            {t('musicSourceProxyUrl')}
            <Input
              id={`music-source-proxy-${item.id}`}
              value={url}
              onChange={(event) => setUrl(event.target.value)}
              placeholder="socks5://user:password@host:1080"
              autoComplete="off"
              spellCheck={false}
              aria-invalid={invalid}
            />
            {invalid ? <span className="text-danger text-[12.5px]">{t('musicSourceProxyInvalid')}</span> : null}
          </label>
          <DialogFooter className="gap-2 sm:justify-between">
            <Button
              type="button"
              variant="ghost"
              disabled={!proxy?.url || save.isPending}
              onClick={() => save.mutate(null)}
            >
              {t('musicSourceProxyClear')}
            </Button>
            <Button type="submit" disabled={!url.trim() || invalid || save.isPending}>
              {save.isPending ? <LoaderCircle className="animate-spin" /> : null}
              {t('save')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
