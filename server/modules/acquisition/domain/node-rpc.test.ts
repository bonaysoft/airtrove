import { describe, expect, it, vi } from 'vitest'
import { downloadGid, liveDetail, nodeTotals, PendingNodeCalls, peerClient } from './node-rpc'

function fakeTimers() {
  const scheduled = new Map<number, () => void>()
  let next = 0
  return {
    scheduled,
    timers: {
      set: (run: () => void) => {
        next += 1
        scheduled.set(next, run)
        return next
      },
      clear: (handle: unknown) => {
        scheduled.delete(handle as number)
      },
    },
  }
}

describe('PendingNodeCalls', () => {
  it('settles a call with the answer of its own socket and forgets it', async () => {
    const { scheduled, timers } = fakeTimers()
    const calls = new PendingNodeCalls<string>(timers)
    const answer = calls.open('call-1', 'node-a', 5_000)
    expect(calls.answer('node-b', { jsonrpc: '2.0', id: 'call-1', result: 'other' })).toBe(false)
    expect(calls.answer('node-a', { jsonrpc: '2.0', id: 'unknown', result: 'stray' })).toBe(false)
    expect(calls.answer('node-a', { jsonrpc: '2.0', id: 'call-1', result: ['ok'] })).toBe(true)
    expect(await answer).toEqual({ jsonrpc: '2.0', id: 'call-1', result: ['ok'] })
    expect(calls.size).toBe(0)
    expect(scheduled.size).toBe(0)
  })

  it('times a call out, and settles every call of a closed socket as offline without leaking', async () => {
    const { scheduled, timers } = fakeTimers()
    const calls = new PendingNodeCalls<string>(timers)
    const late = calls.open('late', 'node-a', 5_000)
    const first = calls.open('first', 'node-b', 5_000)
    const second = calls.open('second', 'node-b', 5_000)
    scheduled.get(1)?.()
    expect(await late).toBe('timeout')
    calls.closed('node-b')
    expect(await Promise.all([first, second])).toEqual(['offline', 'offline'])
    expect(calls.size).toBe(0)
    expect(scheduled.size).toBe(0)
    expect(calls.answer('node-b', { jsonrpc: '2.0', id: 'first', result: [] })).toBe(false)
  })

  it('runs its timeout on real timers', async () => {
    vi.useFakeTimers()
    const calls = new PendingNodeCalls<string>({
      set: (run, ms) => setTimeout(run, ms),
      clear: (h) => clearTimeout(h as number),
    })
    const answer = calls.open('call', 'node', 5_000)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(await answer).toBe('timeout')
    vi.useRealTimers()
  })
})

describe('downloadGid', () => {
  it('derives the same sixteen hex digits a node derives from the download id', async () => {
    expect(await downloadGid('0192f3a4-0000-7000-8000-000000000001')).toBe('bd58049c015e70db')
  })
})

describe('liveDetail', () => {
  it('reads connections, seeders, peers and file progress from a multicall answer', () => {
    expect(
      liveDetail([
        [{ connections: '3', numSeeders: '0', numPieces: '16', infoHash: 'abc' }],
        [[{ index: '1', path: '/d/a.mkv', length: '10', completedLength: '10', selected: 'true', uris: [] }]],
        [
          [
            {
              peerId: '%2DTR4050%2Dabcdefghijkl',
              ip: '198.51.100.2',
              port: '1',
              bitfield: 'ff00',
              downloadSpeed: '5',
              uploadSpeed: '6',
              seeder: 'false',
            },
            {
              peerId: 'unknown',
              ip: '198.51.100.3',
              port: '2',
              bitfield: '',
              downloadSpeed: 'x',
              uploadSpeed: '-1',
              seeder: 'true',
            },
          ],
        ],
      ]),
    ).toEqual({
      connections: 3,
      seeders: 0,
      peers: [
        { address: '198.51.100.2:1', client: 'Transmission 4.0.5.0', downloadBps: 5, uploadBps: 6, progress: 0.5 },
        { address: '198.51.100.3:2', client: null, downloadBps: 0, uploadBps: 0, progress: 1 },
      ],
      files: [{ path: '/d/a.mkv', sizeBytes: 10, completedBytes: 10 }],
    })
  })

  it('has no seeders for a web download and no detail when a call failed', () => {
    expect(liveDetail([[{ connections: '1', numPieces: '0' }], [[]], [[]]])).toEqual({
      connections: 1,
      seeders: null,
      peers: [],
      files: [],
    })
    expect(liveDetail([{ code: 1, message: 'GID x is not found' }, [[]], [[]]])).toBeNull()
    expect(liveDetail([[{}], { code: 1, message: 'no' }, [[]]])).toBeNull()
  })
})

describe('peerClient', () => {
  it('names the client from an Azureus-style or aria2 peer id', () => {
    expect(peerClient('-qB4650-abcdefghijkl')).toBe('qBittorrent 4.6.5.0')
    expect(peerClient('%2DUT355W%2Dabcdefghij')).toBe('µTorrent 3.5.5.W')
    expect(peerClient('A2-1-37-0-abcdefghij')).toBe('aria2 1.37.0')
    expect(peerClient('-ZZ1000-abcdefghijkl')).toBeNull()
    expect(peerClient('M7-2-0--abcdefghijk')).toBeNull()
  })
})

describe('nodeTotals', () => {
  it("reads aria2's global stat with Airtrove's keys, and nothing from an answer that is not one", () => {
    expect(
      nodeTotals([
        [
          {
            downloadSpeed: '2048',
            uploadSpeed: '512',
            numActive: '2',
            numWaiting: '1',
            numStopped: '3',
            numStoppedTotal: '7',
            'airtrove.diskFree': '100',
            'airtrove.diskTotal': '400',
            'airtrove.maxConcurrentTasks': '4',
          },
        ],
      ]),
    ).toEqual({
      activeCount: 2,
      waitingCount: 1,
      stoppedCount: 3,
      downloadBps: 2048,
      uploadBps: 512,
      diskFreeBytes: 100,
      diskTotalBytes: 400,
      maxConcurrentTasks: 4,
    })
    expect(nodeTotals([[{ numActive: '-1', downloadSpeed: 'fast' }]])).toEqual({
      activeCount: 0,
      waitingCount: 0,
      stoppedCount: 0,
      downloadBps: 0,
      uploadBps: 0,
      diskFreeBytes: null,
      diskTotalBytes: null,
      maxConcurrentTasks: null,
    })
    expect(nodeTotals([{ code: 1, message: 'no' }])).toBeNull()
    expect(nodeTotals([[['not', 'a', 'stat']]])).toBeNull()
    expect(nodeTotals([])).toBeNull()
  })
})
