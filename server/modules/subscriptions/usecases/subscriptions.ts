import type { PageOf, PageWindow } from '@server/kernel/domain/page-window'
import { generateUuidV7 } from '@server/kernel/domain/uuidv7'
import { ResourceNotFoundError } from '@server/kernel/errors'
import { artistKey, authorKey, followedSeriesItem, followSeries, titleCard } from '@server/modules/library'
import { getBookAuthor, getMusicArtistPage, resolveSourceTarget } from '@server/modules/metadata'
import { withdrawRequestsOfSubscription } from '@server/modules/requests'
import { bookAuthorIdFromKey } from '@shared/book-address'
import { airMetaIdOf, airMetaKey, isCanonicalAirMetaId, musicRequestTarget, parseTmdbMediaKey } from '@shared/media-key'
import type { MediaSeasonSummary } from '@shared/types/metadata'
import type {
  Subscription,
  SubscriptionInput,
  SubscriptionMode,
  SubscriptionSubject,
} from '@shared/types/subscriptions'
import type { SubscriptionRecord } from '../ports'
import type { Deps } from './deps'

export class SubscriptionInvalidError extends Error {}

const SUBJECTS: readonly SubscriptionSubject[] = ['artist', 'author', 'series']

export function subscriptionSubject(subjectKey: string): SubscriptionSubject | null {
  if (musicRequestTarget(subjectKey) === 'artist') return 'artist'
  if (bookAuthorIdFromKey(subjectKey)) return 'author'
  if (parseTmdbMediaKey(subjectKey)?.kind === 'tv') return 'series'
  return null
}

interface SubjectView {
  title: string
  imageUrl: string | null
}

function toSubscription(record: SubscriptionRecord, view: SubjectView | undefined): Subscription {
  return {
    id: record.id,
    subject: record.source as SubscriptionSubject,
    subjectKey: record.sourceKey,
    mode: record.action === 'request' ? 'auto' : 'notify',
    scope: record.scope,
    bookFormats: record.bookFormats,
    title: view?.title ?? record.sourceKey,
    subtitle: null,
    imageUrl: view?.imageUrl ?? null,
    newCount: record.newCount,
    createdAt: new Date(record.createdAt).toISOString(),
  }
}

async function toSubscriptions(deps: Deps, records: SubscriptionRecord[]): Promise<Subscription[]> {
  const views = await deps.libraryCatalog.views(records.flatMap((record) => (record.itemId ? [record.itemId] : [])))
  return records.map((record) => toSubscription(record, record.itemId ? views.get(record.itemId) : undefined))
}

export async function listSubscriptions(
  deps: Deps,
  userId: string,
  subject: SubscriptionSubject | undefined,
  window: PageWindow,
): Promise<PageOf<Subscription>> {
  const page = await deps.subscriptionsRepo.pageForUser(userId, subject ? [subject] : SUBJECTS, window)
  return { items: await toSubscriptions(deps, page.items), total: page.total }
}

export async function getSubscription(deps: Deps, userId: string, subjectKey: string): Promise<Subscription | null> {
  const record = await findFollow(deps, userId, subjectKey)
  return record ? ((await toSubscriptions(deps, [record]))[0] ?? null) : null
}

async function findFollow(deps: Deps, userId: string, subjectKey: string): Promise<SubscriptionRecord | null> {
  const subject = subscriptionSubject(subjectKey)
  if (!subject) return null
  const id = airMetaIdOf(subjectKey, subject === 'artist' ? 'artist' : 'author')
  if (id && !isCanonicalAirMetaId(id)) {
    const item = await deps.libraryCatalog.find(subject === 'artist' ? artistKey(id) : authorKey(id))
    if (item) subjectKey = (await deps.libraryCatalog.views([item])).get(item)?.mediaKey ?? subjectKey
  }
  return deps.subscriptionsRepo.find(userId, subject, subjectKey)
}

export async function followSubject(
  deps: Deps,
  userId: string,
  subjectKey: string,
  input: SubscriptionInput,
  language?: string,
  now = Date.now(),
): Promise<Subscription> {
  const subject = subscriptionSubject(subjectKey)
  if (!subject) throw new SubscriptionInvalidError('This cannot be followed.')
  validateSettings(subject, input)
  const target = await subjectItem(deps, subject, subjectKey, language)
  const existing = await deps.subscriptionsRepo.find(userId, subject, target.sourceKey)
  const settings = followSettings(subject, input, existing)
  const record = await deps.subscriptionsRepo.subscribe({
    id: generateUuidV7(now),
    userId,
    source: subject,
    ...target,
    connectorId: null,
    listId: null,
    ...settings,
    title: null,
    url: null,
    frequency: null,
    newCount: 0,
    lastResult: null,
    lastError: null,
    nextCheckAt: now,
    checkedAt: null,
    createdAt: now,
    updatedAt: now,
  })
  return (await toSubscriptions(deps, [record]))[0] as Subscription
}

async function subjectItem(deps: Deps, subject: SubscriptionSubject, subjectKey: string, language?: string) {
  if (subject === 'series') return { sourceKey: subjectKey, itemId: await followSeries(deps, subjectKey) }
  const id = airMetaIdOf(subjectKey, subject)
  if (!id) throw new SubscriptionInvalidError('This cannot be followed.')
  const keyOf = subject === 'artist' ? artistKey : authorKey
  const known = await deps.libraryCatalog.find(keyOf(id))
  if (known) {
    const sourceKey = isCanonicalAirMetaId(id)
      ? subjectKey
      : (await deps.libraryCatalog.views([known])).get(known)?.mediaKey
    if (sourceKey) return { sourceKey, itemId: known }
  }
  const details =
    subject === 'artist' ? await getMusicArtistPage(deps, subjectKey) : await getBookAuthor(deps, id, language)
  const { name, photoUrl } = details
  const ids = await deps.libraryCatalog.describe({
    collection: subject === 'artist' ? 'music' : 'books',
    items: [
      { key: keyOf(details.id), card: { title: name, ...(photoUrl ? { details: { posterPath: photoUrl } } : {}) } },
    ],
  })
  return { sourceKey: airMetaKey(subject, details.id), itemId: ids.at(-1) as string }
}

export async function changeSubscription(
  deps: Deps,
  userId: string,
  subjectKey: string,
  input: SubscriptionInput,
  now = Date.now(),
): Promise<Subscription> {
  const current = await findFollow(deps, userId, subjectKey)
  if (!current) throw new ResourceNotFoundError('It is not followed.')
  validateSettings(current.source as SubscriptionSubject, input)
  const settings = followSettings(current.source as SubscriptionSubject, input, current)
  const updated = await deps.subscriptionsRepo.update(
    current.id,
    {
      ...settings,
      ...(settings.action === 'request' && current.action !== 'request' ? { nextCheckAt: now } : {}),
    },
    now,
  )
  if (!updated) throw new ResourceNotFoundError('It is not followed.')
  return (await toSubscriptions(deps, [updated]))[0] as Subscription
}

export async function unfollowSubject(
  deps: Deps,
  userId: string,
  subjectKey: string,
  now = Date.now(),
): Promise<string[]> {
  const current = await findFollow(deps, userId, subjectKey)
  if (!current) throw new ResourceNotFoundError('It is not followed.')
  const withdrawn = await withdrawRequestsOfSubscription(deps, current.id, now)
  await deps.subscriptionsRepo.remove(current.id)
  return withdrawn
}

export async function markSubscriptionSeen(deps: Deps, userId: string, subjectKey: string): Promise<void> {
  const current = await findFollow(deps, userId, subjectKey)
  if (!current) throw new ResourceNotFoundError('It is not followed.')
  await deps.subscriptionsRepo.markSeen(current.id)
}

type FollowSettings = Pick<SubscriptionRecord, 'action' | 'scope' | 'bookFormats'>

function validateSettings(subject: SubscriptionSubject, input: SubscriptionInput) {
  const takesScope = subject === 'artist' || subject === 'author'
  if (input.scope && !takesScope) throw new SubscriptionInvalidError('Only an artist or an author takes a scope.')
  if (input.bookFormats && subject !== 'author') throw new SubscriptionInvalidError('Only an author takes formats.')
}

function followSettings(
  subject: SubscriptionSubject,
  input: SubscriptionInput,
  current: FollowSettings | null,
): FollowSettings {
  const currentMode: SubscriptionMode | null = current ? (current.action === 'request' ? 'auto' : 'notify') : null
  const mode = input.mode ?? currentMode ?? 'notify'
  const takesScope = subject === 'artist' || subject === 'author'
  return {
    action: mode === 'auto' ? 'request' : 'notify',
    scope: takesScope && mode === 'auto' ? (input.scope ?? current?.scope ?? 'new') : null,
    bookFormats: subject === 'author' ? (input.bookFormats ?? current?.bookFormats ?? 'ebook') : null,
  }
}

export async function readSeries(
  deps: Deps,
  subjectKey: string,
  userId?: string,
  language?: string,
): Promise<{ display: { title: string; imageUrl: string | null }; seasons: MediaSeasonSummary[] }> {
  const tmdb = parseTmdbMediaKey(subjectKey)
  if (tmdb?.kind !== 'tv') throw new SubscriptionInvalidError('This cannot be followed.')
  const source = await resolveSourceTarget(deps, 'tmdb', { userId, language })
  await followedSeriesItem(deps, subjectKey)
  const [summary, seasons] = await Promise.all([titleCard(deps, tmdb), deps.mediaProvider.seasons(source, tmdb.tmdbId)])
  return { display: { title: summary.title, imageUrl: summary.posterUrl }, seasons }
}

export function airedSeasons(seasons: readonly MediaSeasonSummary[], now: number): number[] {
  const today = new Date(now).toISOString().slice(0, 10)
  return seasons
    .filter((season) => season.seasonNumber > 0 && season.airDate !== null && season.airDate <= today)
    .map((season) => season.seasonNumber)
    .sort((a, b) => a - b)
}
