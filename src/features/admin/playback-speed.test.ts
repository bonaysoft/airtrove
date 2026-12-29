import { expect, it } from 'vitest'
import { steadySpeed } from './playback-speed'

it('leaves out the fast start some drives give before they slow a read down', () => {
  const throttled = [{ at: 1000, bytes: 1_500_000 }, ...[3000, 4000, 5000, 6000].map((at) => ({ at, bytes: 98_000 }))]
  expect(steadySpeed(throttled)).toBe(98_000)
  expect(steadySpeed([{ at: 500, bytes: 5_000_000 }])).toBe(10_000_000)
  expect(steadySpeed([])).toBe(0)
})
