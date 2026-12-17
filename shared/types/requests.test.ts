import { describe, expect, it } from 'vitest'
import { FULFILMENT_MESSAGES, isRequestMetadataProblem } from './requests'

describe('request metadata problems', () => {
  it.each(['request-source-off', 'request-item-unknown'])('recognizes %s as a request fulfilment message', (code) => {
    expect(isRequestMetadataProblem(code)).toBe(true)
    expect(FULFILMENT_MESSAGES).toContain(code)
  })

  it.each(['no-release', 'not-found', null, undefined])('does not treat %s as a request metadata rejection', (code) => {
    expect(isRequestMetadataProblem(code)).toBe(false)
  })
})
