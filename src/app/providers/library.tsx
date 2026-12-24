import { buildTmdbMediaKey } from '@shared/media-key'
import type { LibraryResourceInput } from '@shared/types/library'
import type { MediaSearchItem } from '@shared/types/metadata'
import type { LibraryStateItem } from '@shared/types/shelf'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { createContext, useCallback, useContext, useEffect, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { getTmdbLanguage } from '@/app/i18n'
import { apiEveryPage, listLibraryStates, removeLibraryResource, saveLibraryResource } from '@/shared/api'
import { queryKeys } from '@/shared/lib/query-keys'

export type MediaStatus = 'none' | 'saved' | 'watched'

interface LibraryContextValue {
  items: LibraryStateItem[]
  loading: boolean
  isSaved: (item: Pick<MediaSearchItem, 'id' | 'kind'>) => boolean
  isWatched: (item: Pick<MediaSearchItem, 'id' | 'kind'>) => boolean
  getResourceStatus: (item: LibraryResourceInput) => MediaStatus
  getMediaStatus: (item: Pick<MediaSearchItem, 'id' | 'kind'>) => MediaStatus
  setResourceStatus: (item: LibraryResourceInput, status: MediaStatus) => Promise<void>
  setMediaStatus: (item: MediaSearchItem, status: MediaStatus) => Promise<void>
  toggleSaved: (item: MediaSearchItem) => Promise<void>
  toggleWatched: (item: MediaSearchItem) => Promise<void>
}

const LibraryContext = createContext<LibraryContextValue | null>(null)

export function LibraryProvider({ children }: { children: ReactNode }) {
  const { t, i18n } = useTranslation()
  const queryClient = useQueryClient()
  const library = useQuery({
    queryKey: queryKeys.library.states,
    queryFn: () => apiEveryPage(listLibraryStates),
  })
  const items = library.data ?? []

  const savedKeys = useMemo(
    () => new Set(items.filter((item) => item.savedAt).map((item) => getMediaKey(item))),
    [items],
  )
  const watchedKeys = useMemo(
    () => new Set(items.filter((item) => item.watchedAt).map((item) => getMediaKey(item))),
    [items],
  )
  const stateByKey = useMemo(() => new Map(items.map((item) => [getMediaKey(item), item])), [items])

  const isSaved = useCallback(
    (item: Pick<MediaSearchItem, 'id' | 'kind'>) => savedKeys.has(getMediaKey(item)),
    [savedKeys],
  )

  const isWatched = useCallback(
    (item: Pick<MediaSearchItem, 'id' | 'kind'>) => watchedKeys.has(getMediaKey(item)),
    [watchedKeys],
  )

  const getMediaStatus = useCallback(
    (item: Pick<MediaSearchItem, 'id' | 'kind'>): MediaStatus => {
      const state = stateByKey.get(getMediaKey(item))
      if (state?.watchedAt) return 'watched'
      if (state?.savedAt) return 'saved'
      return 'none'
    },
    [stateByKey],
  )

  const getResourceStatus = useCallback(
    (item: LibraryResourceInput): MediaStatus => {
      const state = stateByKey.get(item.mediaKey)
      if (state?.watchedAt) return 'watched'
      return state?.savedAt ? 'saved' : 'none'
    },
    [stateByKey],
  )

  const invalidateKind = useCallback(
    (kind: LibraryResourceInput['kind']) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.library.root })
      if (kind !== 'music') return
      void queryClient.invalidateQueries({ queryKey: queryKeys.music.library('album') })
      void queryClient.invalidateQueries({ queryKey: ['music', 'drive', 'page'] })
    },
    [queryClient],
  )

  const saveResource = useMutation({
    mutationFn: (item: Parameters<typeof saveLibraryResource>[0]) =>
      saveLibraryResource({ ...item, language: getTmdbLanguage(i18n.language) }),
    onSuccess: (payload, item) => {
      queryClient.setQueryData<LibraryStateItem[]>(queryKeys.library.states, (current = []) => [
        toLibraryState(payload),
        ...current.filter((libraryItem) => libraryItem.mediaKey !== item.mediaKey),
      ])
      invalidateKind(item.kind)
      toast.success(
        item.kind === 'music' ? t('musicAlbumLiked') : item.status === 'watched' ? t('watchedAdded') : t('savedAdded'),
      )
    },
  })

  const removeResource = useMutation({
    mutationFn: removeLibraryResource,
    onSuccess: (_payload, item) => {
      queryClient.setQueryData<LibraryStateItem[]>(queryKeys.library.states, (current = []) =>
        current.filter((libraryItem) => libraryItem.mediaKey !== item.mediaKey),
      )
      invalidateKind(item.kind)
      toast.success(item.kind === 'music' ? t('musicAlbumUnliked') : t('savedRemoved'))
    },
  })

  const setResourceStatus = useCallback(
    async (item: LibraryResourceInput, status: MediaStatus) => {
      const current = getResourceStatus(item)
      if (current === status) return

      if (status === 'none') {
        await removeResource.mutateAsync(item)
        return
      }

      await saveResource.mutateAsync({ ...item, status })
    },
    [getResourceStatus, removeResource, saveResource],
  )

  const toggleSaved = useCallback(
    async (item: MediaSearchItem) => {
      await setResourceStatus(toLibraryResourceInput(item), savedKeys.has(getMediaKey(item)) ? 'none' : 'saved')
    },
    [savedKeys, setResourceStatus],
  )

  const toggleWatched = useCallback(
    async (item: MediaSearchItem) => {
      await setResourceStatus(toLibraryResourceInput(item), watchedKeys.has(getMediaKey(item)) ? 'none' : 'watched')
    },
    [setResourceStatus, watchedKeys],
  )

  const setMediaStatus = useCallback(
    async (item: MediaSearchItem, status: MediaStatus) => {
      await setResourceStatus(toLibraryResourceInput(item), status)
    },
    [setResourceStatus],
  )

  const value = useMemo(
    () => ({
      items,
      loading: library.isLoading,
      isSaved,
      isWatched,
      getResourceStatus,
      getMediaStatus,
      setResourceStatus,
      setMediaStatus,
      toggleSaved,
      toggleWatched,
    }),
    [
      items,
      library.isLoading,
      isSaved,
      isWatched,
      getResourceStatus,
      getMediaStatus,
      setResourceStatus,
      setMediaStatus,
      toggleSaved,
      toggleWatched,
    ],
  )

  useEffect(() => {
    if (library.error) {
      toast.error(library.error instanceof Error ? library.error.message : t('libraryLoadFailed'))
    }
  }, [library.error, t])

  return <LibraryContext.Provider value={value}>{children}</LibraryContext.Provider>
}

export function useLibrary() {
  const context = useContext(LibraryContext)
  if (!context) throw new Error('LibraryProvider is missing.')
  return context
}

function getMediaKey(item: Pick<MediaSearchItem, 'id' | 'kind'> | LibraryStateItem) {
  if ('mediaKey' in item) return item.mediaKey
  return buildTmdbMediaKey(item.kind, item.id)
}

function toLibraryResourceInput(item: Pick<MediaSearchItem, 'id' | 'kind'>): LibraryResourceInput {
  return {
    mediaKey: buildTmdbMediaKey(item.kind, item.id),
    kind: item.kind,
  }
}

function toLibraryState(item: LibraryStateItem): LibraryStateItem {
  return {
    mediaKey: item.mediaKey,
    id: item.id,
    kind: item.kind,
    savedAt: item.savedAt,
    watchedAt: item.watchedAt,
    updatedAt: item.updatedAt,
    readingCard: item.readingCard,
    heldBook: item.heldBook,
  }
}
