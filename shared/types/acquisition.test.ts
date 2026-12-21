import { expect, it } from 'vitest'
import {
  ADDON_CONFIG_FIELD_TYPES,
  ADDON_CONFIG_PREFIX,
  ADDON_TRUSTED_OPTION,
  INDEXER_KINDS,
  type IndexerKind,
} from './acquisition'

it('[spec: indexing/anynab/added-by-url] offers Anynab beside the Torznab kinds an administrator can add', () => {
  expect(INDEXER_KINDS).toEqual([
    'prowlarr',
    'knaben',
    'jackett',
    'torznab',
    'newznab',
    'anynab',
    'yts',
    'torrentscsv',
    'subsplease',
  ])
  expect(INDEXER_KINDS.includes('anynab' satisfies IndexerKind)).toBe(true)
  expect(INDEXER_KINDS.includes('newznab' satisfies IndexerKind)).toBe(true)
})

it('[spec: indexing/anynab/added-by-url] names the addon config field types and the stored settings the form and gateway share', () => {
  expect(ADDON_CONFIG_FIELD_TYPES).toEqual(['string', 'number', 'boolean', 'select'])
  expect(ADDON_TRUSTED_OPTION).toBe('trusted')
  expect(`${ADDON_CONFIG_PREFIX}region`).toBe('config.region')
  expect(ADDON_TRUSTED_OPTION.startsWith(ADDON_CONFIG_PREFIX)).toBe(false)
})
