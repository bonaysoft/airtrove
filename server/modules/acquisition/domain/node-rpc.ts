import type {
  Aria2File,
  Aria2GlobalStat,
  Aria2Peer,
  Aria2Status,
  RpcErrorResponse,
  RpcResult,
} from '@shared/node-channel'
import type { AdminDownloadTaskLive, DownloaderNodeTotals } from '@shared/types/acquisition'

export interface NodeRpcCall {
  method: string
  params?: unknown[]
}

export type NodeRpcAnswer =
  | { answered: true; results: unknown[] }
  | { answered: false; reason: 'offline' | 'unsupported' | 'timeout' }

export type NodeRpcSettled = Extract<NodeRpcAnswer, { answered: false }>['reason'] | RpcResult | RpcErrorResponse

interface Timers {
  set: (run: () => void, ms: number) => unknown
  clear: (handle: unknown) => void
}

export class PendingNodeCalls<Socket> {
  private readonly pending = new Map<string, { socket: Socket; settle: (outcome: NodeRpcSettled) => void }>()

  constructor(private readonly timers: Timers) {}

  open(id: string, socket: Socket, timeoutMs: number): Promise<NodeRpcSettled> {
    return new Promise((resolve) => {
      const timer = this.timers.set(() => settle('timeout'), timeoutMs)
      const settle = (outcome: NodeRpcSettled) => {
        this.timers.clear(timer)
        this.pending.delete(id)
        resolve(outcome)
      }
      this.pending.set(id, { socket, settle })
    })
  }

  answer(socket: Socket, response: RpcResult | RpcErrorResponse): boolean {
    const id = typeof response.id === 'string' ? response.id : null
    const call = id === null ? undefined : this.pending.get(id)
    if (!call || call.socket !== socket) return false
    call.settle(response)
    return true
  }

  closed(socket: Socket): void {
    for (const call of [...this.pending.values()]) if (call.socket === socket) call.settle('offline')
  }

  get size(): number {
    return this.pending.size
  }
}

export async function downloadGid(downloadId: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(downloadId)))
  return [...digest.subarray(0, 8)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

export const NODE_TOTALS_CALLS: readonly NodeRpcCall[] = [{ method: 'aria2.getGlobalStat' }]

export function nodeTotals(results: unknown[]): DownloaderNodeTotals | null {
  const reported = multicallResult(results[0])
  if (!isObject<Aria2GlobalStat>(reported)) return null
  const optional = (value: string | undefined) => (value === undefined ? null : count(value))
  return {
    activeCount: count(reported.numActive),
    waitingCount: count(reported.numWaiting),
    stoppedCount: count(reported.numStopped),
    downloadBps: count(reported.downloadSpeed),
    uploadBps: count(reported.uploadSpeed),
    diskFreeBytes: optional(reported['airtrove.diskFree']),
    diskTotalBytes: optional(reported['airtrove.diskTotal']),
    maxConcurrentTasks: optional(reported['airtrove.maxConcurrentTasks']),
  }
}

export const LIVE_STATUS_KEYS = ['status', 'connections', 'numSeeders', 'numPieces', 'infoHash'] as const

export async function liveDetailCalls(downloadId: string): Promise<NodeRpcCall[]> {
  const gid = await downloadGid(downloadId)
  return [
    { method: 'aria2.tellStatus', params: [gid, LIVE_STATUS_KEYS] },
    { method: 'aria2.getFiles', params: [gid] },
    { method: 'aria2.getPeers', params: [gid] },
  ]
}

export function liveDetail(results: unknown[]): AdminDownloadTaskLive | null {
  const [status, files, peers] = results.map(multicallResult)
  if (!isObject<Aria2Status>(status) || !Array.isArray(files) || !Array.isArray(peers)) return null
  const { connections, numSeeders, numPieces, infoHash } = status
  const pieces = count(numPieces)
  return {
    connections: count(connections),
    seeders: infoHash ? count(numSeeders) : null,
    peers: (peers as Aria2Peer[]).map((peer) => ({
      address: peer.ip.includes(':') ? `[${peer.ip}]:${peer.port}` : `${peer.ip}:${peer.port}`,
      client: peerClient(peer.peerId),
      downloadBps: count(peer.downloadSpeed),
      uploadBps: count(peer.uploadSpeed),
      progress: peer.seeder === 'true' ? 1 : pieces > 0 ? Math.min(1, heldPieces(peer.bitfield) / pieces) : 0,
    })),
    files: (files as Aria2File[]).map((file) => ({
      path: file.path,
      sizeBytes: count(file.length),
      completedBytes: count(file.completedLength),
    })),
  }
}

export async function pieceHashesCall(downloadId: string, indexes: readonly number[]): Promise<NodeRpcCall> {
  return { method: 'airtrove.getPieceHashes', params: [await downloadGid(downloadId), indexes] }
}

export function pieceHashes(results: unknown[], indexes: readonly number[]): Map<number, string> | null {
  const hashes = multicallResult(results[0])
  if (!Array.isArray(hashes) || hashes.length !== indexes.length) return null
  if (!hashes.every((hash) => typeof hash === 'string' && /^[0-9a-f]{40}$/u.test(hash))) return null
  return new Map(indexes.map((index, at) => [index, hashes[at] as string]))
}

const AZUREUS_CLIENTS: Record<string, string> = {
  AZ: 'Vuze',
  BC: 'BitComet',
  BI: 'BiglyBT',
  BT: 'BitTorrent',
  DE: 'Deluge',
  GT: 'anacrolix/torrent',
  KT: 'KTorrent',
  lt: 'rTorrent',
  LT: 'libtorrent',
  qB: 'qBittorrent',
  SD: 'Thunder',
  TR: 'Transmission',
  UT: 'µTorrent',
  UW: 'µTorrent Web',
  WW: 'WebTorrent',
  XL: 'Xunlei',
}

export function peerClient(encodedPeerId: string): string | null {
  const id = encodedPeerId.replace(/%([0-9A-F]{2})/gi, (_, hex: string) =>
    String.fromCharCode(Number.parseInt(hex, 16)),
  )
  if (id.startsWith('A2-')) return `aria2 ${id.slice(3).split('-').slice(0, 3).join('.')}`
  const azureus = /^-([A-Za-z]{2})([0-9A-Za-z]{4})-/.exec(id)
  if (!azureus) return null
  const name = AZUREUS_CLIENTS[azureus[1] as string]
  return name ? `${name} ${[...(azureus[2] as string)].join('.')}` : null
}

function multicallResult(entry: unknown): unknown {
  return Array.isArray(entry) ? entry[0] : null
}

function heldPieces(bitfield: string): number {
  let held = 0
  for (const digit of bitfield) {
    let nibble = Number.parseInt(digit, 16)
    while (nibble > 0) {
      held += nibble & 1
      nibble >>= 1
    }
  }
  return held
}

function count(value: string | undefined): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0
}

function isObject<T>(value: unknown): value is Partial<T> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
