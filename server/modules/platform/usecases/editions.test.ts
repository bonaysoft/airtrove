import type { CloudRegistration } from '@shared/settings'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { beforeAll, describe, expect, it } from 'vitest'
import { createMemorySiteSettings } from '../testing'
import { assertProFeature, assertWithinLimit, editionState, getEditionSummary, ProRequiredError } from './editions'

const NOW = Date.parse('2026-12-02T10:00:00.000Z')
const PRODUCT_LINE = 'airtrove'

let signingKey: CryptoKey
let publicKey: string

beforeAll(async () => {
  const pair = await generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true })
  signingKey = pair.privateKey
  publicKey = ((await exportJWK(pair.publicKey)).x as string) ?? ''
})

const EDITION_NAMES: Record<string, string> = { plus: 'Plus', pro: 'Pro' }

const quotasOf = (storages: number | null, members: number | null) => ({
  storages,
  downloadNodes: 2,
  members,
  indexers: 3,
  notificationChannels: 3,
  listLinks: 5,
})

async function rulesCertificate(
  input: { current?: { key: string; rank: number; quotas: Record<string, number | null>; features: string[] } } = {},
) {
  const current = input.current ?? null
  return new SignJWT({
    product_line: PRODUCT_LINE,
    baseline: { quotas: quotasOf(1, 5) },
    editions: [
      { key: 'plus', name: 'Plus', rank: 1, quotas: quotasOf(3, 15), features: [] },
      { key: 'pro', name: 'Pro', rank: 2, quotas: quotasOf(null, null), features: ['pro', 'weeklyQuotas'] },
    ],
    current: current ? { ...current, name: EDITION_NAMES[current.key] ?? current.key, license_id: 'lic_1' } : null,
  })
    .setProtectedHeader({ alg: 'EdDSA', typ: 'rules+jwt' })
    .setIssuer('https://cloud.test')
    .setSubject('ins_1')
    .setIssuedAt(NOW / 1000)
    .setExpirationTime(Math.floor(Date.now() / 1000) + 7 * 24 * 60 * 60)
    .sign(signingKey)
}

async function deps(
  input: { rules?: string | null; license?: CloudRegistration['license']; licenseRulesKey?: string } = {},
) {
  const registration: CloudRegistration = {
    instanceId: 'ins_1',
    rules: input.rules ?? null,
    license: input.license ?? null,
    account: null,
    services: [],
    links: {
      manage: 'https://cloud.test/instances',
      editions: { plus: 'https://cloud.test/buy-plus', pro: 'https://cloud.test/buy-pro' },
      services: {},
    },
    hostedRefusal: null,
    syncedAt: NOW,
  }
  return {
    siteSettings: createMemorySiteSettings({ cloud_registration: registration }),
    licenseRulesKey: input.licenseRulesKey,
  }
}

const counts = {
  storages: [] as string[],
  downloadNodes: [] as string[],
  members: [] as string[],
  indexers: [] as string[],
  notificationChannels: [] as string[],
  listLinks: [] as string[],
}

const plusLicense: CloudRegistration['license'] = {
  id: 'lic_1',
  edition: 'plus',
  status: 'active',
  entitlements: [],
  limits: {},
}

describe('the rules an instance verified decide what it may do [spec: editions/verified-rules]', () => {
  it('holds the baseline caps without a license, and offers every edition above', async () => {
    const state = await editionState(await deps({ rules: await rulesCertificate(), licenseRulesKey: publicKey }))
    expect(state.edition).toBe('community')
    expect(state.cap('storages')).toBe(1)
    expect(state.cap('members')).toBe(5)
    expect(state.features).toEqual([])
    expect(state.upgrades.map((upgrade) => upgrade.key)).toEqual(['plus', 'pro'])
    expect(state.upgrades[0].quotas.storages).toBe(3)
    expect(state.upgrades[0].purchaseUrl).toBe('https://cloud.test/buy-plus')
  })

  it('holds a Plus license to its caps, offers Pro alone, and asks for Plus at a Community cap', async () => {
    const rules = await rulesCertificate({
      current: { key: 'plus', rank: 1, quotas: quotasOf(3, 15), features: [] },
    })
    const state = await editionState(await deps({ rules, license: plusLicense, licenseRulesKey: publicKey }))
    expect(state).toMatchObject({ edition: 'plus', editionName: 'Plus', features: [] })
    expect(state.cap('storages')).toBe(3)
    expect(state.upgrades.map((upgrade) => upgrade.key)).toEqual(['pro'])
    expect(state.requiredFor({ limit: 'storages' })).toBe('pro')

    const community = await editionState(await deps({ rules: await rulesCertificate(), licenseRulesKey: publicKey }))
    expect(community.requiredFor({ limit: 'storages' })).toBe('plus')
    expect(community.requiredFor({ limit: 'members' })).toBe('plus')
    expect(community.requiredFor({ feature: 'weeklyQuotas' })).toBe('pro')
  })

  it('refuses a limit its edition caps, and a feature its edition does not grant', async () => {
    const rules = await rulesCertificate({ current: { key: 'plus', rank: 1, quotas: quotasOf(3, 15), features: [] } })
    const withRules = await deps({ rules, license: plusLicense, licenseRulesKey: publicKey })
    await expect(assertWithinLimit(withRules, 'storages', async () => 3)).rejects.toEqual(
      expect.objectContaining({
        name: 'ProRequiredError',
        requirement: { kind: 'limit', limit: 'storages', max: 3, edition: 'pro' },
      }),
    )
    await expect(assertWithinLimit(withRules, 'storages', async () => 2)).resolves.toBeUndefined()
    await expect(assertProFeature(withRules, 'weeklyQuotas')).rejects.toBeInstanceOf(ProRequiredError)
  })

  it('takes a cap its edition lifts from the rules instead of counting', async () => {
    const rules = await rulesCertificate({
      current: { key: 'pro', rank: 2, quotas: quotasOf(null, null), features: ['pro'] },
    })
    const withRules = await deps({
      rules,
      license: { ...plusLicense, edition: 'pro', entitlements: ['pro'] },
      licenseRulesKey: publicKey,
    })
    let counted = 0
    await assertWithinLimit(withRules, 'storages', async () => {
      counted += 1
      return 99
    })
    expect(counted).toBe(0)
  })

  it('grants nothing from a rules document it cannot verify', async () => {
    for (const rules of [
      await rulesCertificate(),
      await new SignJWT({ product_line: PRODUCT_LINE, baseline: { quotas: {} }, editions: [] })
        .setProtectedHeader({ alg: 'EdDSA', typ: 'rules+jwt' })
        .setSubject('ins_other')
        .setExpirationTime(Math.floor(Date.now() / 1000) + 60)
        .sign(signingKey),
      await new SignJWT({ product_line: PRODUCT_LINE, baseline: { quotas: {} }, editions: [] })
        .setProtectedHeader({ alg: 'EdDSA', typ: 'rules+jwt' })
        .setSubject('ins_1')
        .setExpirationTime(Math.floor(Date.now() / 1000) - 60)
        .sign(signingKey),
      'not-a-jwt',
    ]) {
      const state = await editionState(await deps({ rules, licenseRulesKey: publicKey }))
      expect(state.edition).toBe('community')
      expect(state.cap('storages')).toBe(1)
    }
  })
})

describe('an edition read from a licence alone, while the cloud states no rules', () => {
  it('keeps Community’s caps and offers Pro', async () => {
    const state = await editionState(await deps())
    expect(state).toMatchObject({ edition: 'community', editionName: null, features: [] })
    expect(state.cap('storages')).toBe(1)
    expect(state.upgrades.map((upgrade) => upgrade.key)).toEqual(['pro'])
  })

  it('unlocks everything the pro entitlement names', async () => {
    const state = await editionState(await deps({ license: { ...plusLicense, edition: 'pro', entitlements: ['pro'] } }))
    expect(state.edition).toBe('pro')
    expect(state.cap('members')).toBeNull()
    expect(state.features).toContain('weeklyQuotas')
    expect(state.upgrades).toEqual([])
  })
})

describe('the sentence an administrator reads when the dialog does not explain the refusal', () => {
  it('names the resource a limit caps and the edition that lifts it', async () => {
    const community = await deps()
    const error = await assertWithinLimit(community, 'indexers', async () => 1).catch((cause: unknown) => cause)
    expect(error).toBeInstanceOf(ProRequiredError)
    expect((error as ProRequiredError).message).toBe('This edition allows 1 indexer; Pro allows more.')
  })

  it('names the feature a Pro feature gates and the edition that grants it', async () => {
    const community = await deps()
    const error = await assertProFeature(community, 'machineTranslatedSubtitles').catch((cause: unknown) => cause)
    expect(error).toBeInstanceOf(ProRequiredError)
    expect((error as ProRequiredError).message).toBe('Machine-translated subtitles require Pro.')
  })
})

describe('the edition summary', () => {
  it('counts what the caller passes against the cap the rules state', async () => {
    const rules = await rulesCertificate({ current: { key: 'plus', rank: 1, quotas: quotasOf(3, 15), features: [] } })
    const summary = await getEditionSummary(
      await deps({ rules, license: plusLicense, licenseRulesKey: publicKey }),
      { ...counts, storages: ['Drive', 'NAS', 'Backup'] },
      null,
      NOW,
    )
    expect(summary).toMatchObject({ edition: 'plus', editionName: 'Plus' })
    expect(summary.usage.find((item) => item.limit === 'storages')).toMatchObject({ used: 3, max: 3 })
    expect(summary.usage.find((item) => item.limit === 'members')).toMatchObject({ used: 0, max: 15 })
    expect(summary.license).toMatchObject({ id: 'lic_1', edition: 'plus' })
  })
})
