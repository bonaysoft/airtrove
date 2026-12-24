import {
  DEFAULT_STORAGE_DIRECTORIES,
  hasConflictingAudioDirectories,
  normalizeStorageDirectory,
  resolveStorageDirectories,
} from '@shared/download-metadata'
import {
  STORAGE_DIRECTORY_KEYS,
  type StorageDirectories,
  type StorageDirectoriesInput,
  type StorageDirectoryKey,
} from '@shared/types/storage'
import { ChevronDown, ChevronRight, Folder } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { cn } from '@/shared/lib/utils'
import { Input } from '@/shared/ui/input'

export type StorageDirectoriesForm = Record<StorageDirectoryKey, string>

export function createStorageDirectoriesForm(directories?: StorageDirectories | null): StorageDirectoriesForm {
  return {
    movie: directories?.movie ?? '',
    tv: directories?.tv ?? '',
    music: directories?.music ?? '',
    ebook: directories?.ebook ?? '',
    audiobook: directories?.audiobook ?? '',
  }
}

export function validateStorageDirectoriesForm(
  form: StorageDirectoriesForm,
  t: (key: string) => string,
): { fieldErrors: Partial<Record<StorageDirectoryKey, string>>; conflictError: string | null } {
  const fieldErrors: Partial<Record<StorageDirectoryKey, string>> = {}
  const normalized: StorageDirectories = {}
  for (const key of STORAGE_DIRECTORY_KEYS) {
    const raw = form[key].trim()
    if (!raw) continue
    const clean = normalizeStorageDirectory(raw)
    if (clean === null) {
      fieldErrors[key] = t('storageDirectoryInvalid')
    } else if (clean) {
      normalized[key] = clean
    }
  }
  const conflictError =
    Object.keys(fieldErrors).length === 0 && hasConflictingAudioDirectories(normalized)
      ? t('storageDirectoryAudioConflict')
      : null
  return { fieldErrors, conflictError }
}

export function buildStorageDirectoriesPatch(form: StorageDirectoriesForm): StorageDirectoriesInput {
  const patch: StorageDirectoriesInput = {}
  for (const key of STORAGE_DIRECTORY_KEYS) {
    const clean = normalizeStorageDirectory(form[key])
    patch[key] = clean ? clean : null
  }
  return patch
}

export function buildStorageDirectoriesCreate(form: StorageDirectoriesForm): StorageDirectoriesInput | undefined {
  const result: StorageDirectoriesInput = {}
  for (const key of STORAGE_DIRECTORY_KEYS) {
    const clean = normalizeStorageDirectory(form[key])
    if (clean && clean !== DEFAULT_STORAGE_DIRECTORIES[key]) result[key] = clean
  }
  return Object.keys(result).length > 0 ? result : undefined
}

const DIRECTORY_LABEL_KEYS: Record<StorageDirectoryKey, string> = {
  movie: 'storageDirectoryMovie',
  tv: 'storageDirectoryTv',
  music: 'storageDirectoryMusic',
  ebook: 'storageDirectoryEbook',
  audiobook: 'storageDirectoryAudiobook',
}

export function StorageDirectoriesFields({
  value,
  prefix,
  onChange,
  defaultExpanded,
  fieldErrors = {},
  conflictError = null,
}: {
  value: StorageDirectoriesForm
  prefix?: string
  onChange: (next: StorageDirectoriesForm) => void
  defaultExpanded?: boolean
  fieldErrors?: Partial<Record<StorageDirectoryKey, string>>
  conflictError?: string | null
}) {
  const { t } = useTranslation()
  const customCount = STORAGE_DIRECTORY_KEYS.filter((key) => {
    const clean = normalizeStorageDirectory(value[key])
    return Boolean(clean && clean !== DEFAULT_STORAGE_DIRECTORIES[key])
  }).length
  const [open, setOpen] = useState(() => Boolean(defaultExpanded || customCount > 0))
  const expanded = open || Boolean(conflictError) || Object.keys(fieldErrors).length > 0

  const resolved = resolveStorageDirectories({
    movie: normalizeStorageDirectory(value.movie) || undefined,
    tv: normalizeStorageDirectory(value.tv) || undefined,
    music: normalizeStorageDirectory(value.music) || undefined,
    ebook: normalizeStorageDirectory(value.ebook) || undefined,
    audiobook: normalizeStorageDirectory(value.audiobook) || undefined,
  })
  const cleanPrefix = prefix?.trim().replace(/^\/+|\/+$/gu, '') ?? ''
  const previewBase = cleanPrefix ? `/${cleanPrefix}` : ''

  return (
    <div className="rounded-xl border border-line bg-glass">
      <button
        type="button"
        onClick={() => setOpen((current) => !current)}
        aria-expanded={expanded}
        className="flex w-full items-center justify-between gap-3 px-3.5 py-3 text-left"
      >
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="font-semibold text-[13px] text-ink">{t('storageDirectoriesTitle')}</span>
            {customCount > 0 ? (
              <span className="rounded-full bg-ink/10 px-2 py-0.5 font-medium text-[11px] text-ink">
                {t('storageDirectoriesCustomCount', { count: customCount })}
              </span>
            ) : (
              <span className="text-[12px] text-ink-3">{t('storageDirectoriesDefaultSummary')}</span>
            )}
          </div>
          <p className="mt-0.5 truncate font-mono text-[11px] text-ink-3">
            {`${previewBase}/${resolved.movie} · ${resolved.tv} · ${resolved.music} · ${resolved.ebook} · ${resolved.audiobook}`}
          </p>
        </div>
        {expanded ? (
          <ChevronDown className="size-4 shrink-0 text-ink-3" aria-hidden="true" />
        ) : (
          <ChevronRight className="size-4 shrink-0 text-ink-3" aria-hidden="true" />
        )}
      </button>

      {expanded ? (
        <div className="flex flex-col gap-3.5 border-line border-t px-3.5 pt-3 pb-3.5">
          <p className="text-[12px] text-ink-3 leading-relaxed">{t('storageDirectoriesHint')}</p>
          <div className="grid gap-3 sm:grid-cols-2">
            {STORAGE_DIRECTORY_KEYS.map((key) => {
              const error = fieldErrors[key]
              const id = `storage-dir-${key}`
              return (
                <div key={key} className="flex flex-col gap-1">
                  <label htmlFor={id} className="font-medium text-[12px] text-ink-2">
                    {t(DIRECTORY_LABEL_KEYS[key])}
                  </label>
                  <Input
                    id={id}
                    value={value[key]}
                    onChange={(event) => onChange({ ...value, [key]: event.target.value })}
                    placeholder={DEFAULT_STORAGE_DIRECTORIES[key]}
                    className={cn('font-mono mouse:text-[13px]', error && 'border-danger')}
                  />
                  {error ? <p className="text-[11px] text-danger">{error}</p> : null}
                </div>
              )
            })}
          </div>
          {conflictError ? <p className="text-[12px] text-danger">{conflictError}</p> : null}
          <div className="flex items-center gap-2 rounded-lg bg-ground px-3 py-2 text-[12px] text-ink-2">
            <Folder className="size-3.5 shrink-0 text-ink-3" aria-hidden="true" />
            <span className="truncate font-mono">{`${previewBase}/${resolved.movie}/...`}</span>
          </div>
        </div>
      ) : null}
    </div>
  )
}
