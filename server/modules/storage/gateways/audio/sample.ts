import { Buffer } from 'node:buffer'
import type { StoredFileRequest } from '../../ports'
import { createStoredFileProxy } from '../stored-file-proxy'

const WINDOW = 16 * 1024
const MAX_REQUESTS = 6
const MAX_BYTES = 96 * 1024

export class AudioSample {
  readonly window: number
  private readonly timeout = AbortSignal.timeout(15_000)
  private readonly proxy = createStoredFileProxy((url, init) => fetch(url, { ...init, signal: this.timeout }))
  private offset = 0
  private bytes: Buffer = Buffer.alloc(0)
  private requests = 0
  private remaining: number

  constructor(
    private readonly request: StoredFileRequest,
    readonly size: number,
  ) {
    this.window = Math.min(WINDOW, Math.floor(size / 4))
    this.remaining = Math.min(Math.floor(size / 2), MAX_BYTES)
  }

  async read(start: number, length: number): Promise<Buffer | undefined> {
    if (start < 0 || length <= 0 || start + length > this.size) return
    const index = start - this.offset
    if (index >= 0 && index + length <= this.bytes.length) return this.bytes.subarray(index, index + length)
    if (length > this.remaining || this.requests >= MAX_REQUESTS) return

    const count = Math.min(Math.max(length, this.window), this.size - start, this.remaining)
    const end = start + count - 1
    this.requests++
    this.remaining -= count
    const response = await this.proxy.fetch(this.request, { method: 'GET', range: `bytes=${start}-${end}` })
    const range = response.headers.get('content-range')
    const declared = response.headers.get('content-length')
    if (
      response.status !== 206 ||
      (range && range !== `bytes ${start}-${end}/${this.size}`) ||
      Number(declared) > count
    ) {
      await response.body?.cancel()
      this.remaining = 0
      if (!response.ok) {
        throw new Error(`Audio range request failed with HTTP ${response.status}.`)
      }
      return
    }

    const reader = response.body?.getReader()
    if (!reader) throw new Error('Missing audio range response body.')
    const bytes = Buffer.alloc(count)
    let received = 0
    try {
      while (received < count) {
        const { value, done } = await reader.read()
        if (done) {
          if (range || response.headers.has('content-length')) throw new Error('Incomplete audio range response.')
          break
        }
        if (!value.length || value.length > count - received) return
        bytes.set(value, received)
        received += value.length
      }
    } finally {
      await reader.cancel().catch(() => {})
    }
    this.offset = start
    this.bytes = bytes.subarray(0, received)
    if (received >= length) return this.bytes.subarray(0, length)
  }
}
