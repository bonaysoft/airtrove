import {
  type EditionLimit,
  type EditionUpgrade,
  PRO_REQUIRED_PROBLEM,
  type ProFeature,
  type ProRequirement,
} from '@shared/editions'
import { useQuery } from '@tanstack/react-query'
import { useCallback, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router'
import { AdminGlyph } from '@/features/admin/admin-glyphs'
import { adminButtonClass, adminButtonLightClass } from '@/features/admin/admin-ui'
import { ApiError, getEdition } from '@/shared/api'
import { queryKeys } from '@/shared/lib/query-keys'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/shared/ui/dialog'

export function useEdition() {
  return useQuery({ queryKey: queryKeys.edition, queryFn: getEdition })
}

export function proRequirementOf(error: unknown): ProRequirement | null {
  if (!(error instanceof ApiError) || error.status !== 403 || error.problemType !== PRO_REQUIRED_PROBLEM) return null
  const { limit, feature, edition, max } = error.problem ?? {}
  const target = typeof edition === 'string' ? edition : null
  if (typeof limit === 'string') {
    return {
      kind: 'limit',
      limit: limit as EditionLimit,
      edition: target ?? '',
      max: typeof max === 'number' ? max : null,
    }
  }
  if (typeof feature === 'string') return { kind: 'feature', feature: feature as ProFeature, edition: target ?? '' }
  return null
}

export function useProGate() {
  const edition = useEdition()
  const [requirement, setRequirement] = useState<ProRequirement | null>(null)
  const data = edition.data

  const allowsMore = useCallback(
    (limit: EditionLimit) => {
      const item = data?.usage.find((entry) => entry.limit === limit)
      if (item && item.max !== null && item.used >= item.max) {
        setRequirement({ kind: 'limit', limit, edition: '', max: item.max })
        return false
      }
      return true
    },
    [data],
  )

  const allowsFeature = useCallback(
    (feature: ProFeature) => {
      if (data && !data.features.includes(feature)) {
        setRequirement({ kind: 'feature', feature, edition: '' })
        return false
      }
      return true
    },
    [data],
  )

  const explains = useCallback(
    (error: unknown) => {
      const found = proRequirementOf(error)
      if (found) {
        setRequirement(found)
        void edition.refetch()
      }
      return found !== null
    },
    [edition],
  )

  const upgrades = upgradesFor(requirement, data)
  const dialog = (
    <ProRequiredDialog requirement={requirement} upgrades={upgrades} onClose={() => setRequirement(null)} />
  )
  return { edition: data, allowsMore, allowsFeature, explains, explain: setRequirement, dialog }
}

export type ProGate = ReturnType<typeof useProGate>

function allowsText(
  upgrade: EditionUpgrade,
  requirement: ProRequirement | null,
  t: (key: string, options?: Record<string, unknown>) => string,
): string {
  if (requirement?.kind !== 'limit') return t('editionUpgradeFeature')
  const cap = upgrade.quotas[requirement.limit]
  return cap === null || cap === undefined ? t('editionUpgradeUnlimited') : t('editionUpgradeAllows', { max: cap })
}

function upgradesFor(
  requirement: ProRequirement | null,
  edition: { usage: Array<{ limit: EditionLimit; max: number | null }>; upgrades: EditionUpgrade[] } | undefined,
): EditionUpgrade[] {
  if (!requirement || !edition) return []
  return edition.upgrades.filter((upgrade) => {
    if (requirement.kind === 'feature') return upgrade.features.includes(requirement.feature)
    const cap = upgrade.quotas[requirement.limit]
    if (cap === null) return true
    const held = edition.usage.find((item) => item.limit === requirement.limit)?.max ?? null
    return cap !== undefined && (held === null || cap > held)
  })
}

function requirementKey(requirement: ProRequirement): string {
  return requirement.kind === 'limit' ? `proLimit_${requirement.limit}` : `proFeature_${requirement.feature}`
}

export function ProRequiredDialog({
  requirement,
  upgrades = [],
  onClose,
}: {
  requirement: ProRequirement | null
  upgrades?: EditionUpgrade[]
  onClose: () => void
}) {
  const { t } = useTranslation()
  const key = requirement ? requirementKey(requirement) : null
  const offered = upgrades.filter((upgrade) => upgrade.purchaseUrl !== null)
  return (
    <Dialog open={requirement !== null} onOpenChange={(open) => (open ? null : onClose())}>
      <DialogContent className="gap-0 p-0 sm:max-w-[480px]" showCloseButton={false}>
        <div className="flex flex-col gap-2.5 px-6 pt-6 pb-1">
          <span className="grid size-11 place-items-center rounded-xl bg-glass-hover">
            <AdminGlyph name="key" className="size-[22px]" />
          </span>
          <DialogTitle className="mt-1.5 font-bold text-[18px] text-ink">{key ? t(`${key}Title`) : null}</DialogTitle>
          <DialogDescription className="text-[14px] text-ink-2 leading-[1.65]">
            {key ? t(`${key}Body`) : null}
          </DialogDescription>
        </div>
        {offered.length > 0 ? (
          <div className="grid gap-2 px-6 pt-4">
            {offered.map((upgrade) => (
              <a
                key={upgrade.key}
                href={upgrade.purchaseUrl as string}
                target="_blank"
                rel="noreferrer"
                className="flex items-center justify-between gap-3 rounded-xl border border-line px-4 py-3 transition-colors hover:bg-glass-hover"
              >
                <span className="font-bold text-[14.5px] text-ink">{upgrade.name}</span>
                <span className="text-[12.5px] text-ink-3">{allowsText(upgrade, requirement, t)}</span>
              </a>
            ))}
          </div>
        ) : null}
        <footer className="flex justify-end gap-2 px-6 pt-4 pb-6">
          <button type="button" className={adminButtonClass} onClick={onClose}>
            {t('cancel')}
          </button>
          <Link to="/admin/site" className={adminButtonLightClass} onClick={onClose}>
            {t('proLearnMore')}
          </Link>
        </footer>
      </DialogContent>
    </Dialog>
  )
}
