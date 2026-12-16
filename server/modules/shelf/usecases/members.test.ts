import { describe, expect, it, vi } from 'vitest'
import { forgetMember, moveSongRows } from './members'

describe('forgetMember', () => {
  it('deletes a removed member’s rows, safely twice', async () => {
    const deleteMember = vi.fn(async () => undefined)
    const deps = { memberRowsRepo: { keptItems: vi.fn(), deleteMember, moveItem: vi.fn() } }
    await forgetMember(deps, { userId: 'member-1' })
    await forgetMember(deps, { userId: 'member-1' })
    expect(deleteMember.mock.calls).toEqual([['member-1'], ['member-1']])
  })
})

describe('moveSongRows', () => {
  it('moves a merged song’s rows to the song it became, safely twice', async () => {
    const moveItem = vi.fn(async (_from: string, _to: string, _now: number) => undefined)
    const deps = { memberRowsRepo: { keptItems: vi.fn(), deleteMember: vi.fn(), moveItem } }
    await moveSongRows(deps, { fromItemId: 'platform', toItemId: 'song' })
    await moveSongRows(deps, { fromItemId: 'platform', toItemId: 'song' })
    expect(moveItem.mock.calls.map(([from, to]) => [from, to])).toEqual([
      ['platform', 'song'],
      ['platform', 'song'],
    ])
  })
})
