import { Buffer } from 'node:buffer'
import type { StoredFileRequest } from '../../ports'
import { createStoredFileProxy } from '../stored-file-proxy'

export interface SampleLimits {
  window: number
  maxRequests: number
  maxBytes: number
  halfOfFile?: boolean
  label: string
}

const AUDIO_LIMITS: SampleLimits = {
  window: 16 * 1024,
  maxRequests: 6,
  maxBytes: 96 * 1024,
  halfOfFile: true,
  label: 'audio',
}

export class RangeSample {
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
    private readonly limits: SampleLimits,
  ) {
    this.window = Math.min(limits.window, Math.floor(size / 4))
    this.remaining = limits.halfOfFile ? Math.min(Math.floor(size / 2), limits.maxBytes) : limits.maxBytes
  }

  async read(start: number, length: number): Promise<Buffer | undefined> {
    if (start < 0 || length <= 0 || start + length > this.size) return
    const index = start - this.offset
    if (index >= 0 && index + length <= this.bytes.length) return this.bytes.subarray(index, index + length)
    if (length > this.remaining || this.requests >= this.limits.maxRequests) return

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
        const label = this.limits.label
        throw new Error(
          `${label[0]?.toUpperCase()}${label.slice(1)} range request failed with HTTP ${response.status}.`,
        )
      }
      return
    }

    const reader = response.body?.getReader()
    if (!reader) throw new Error(`Missing ${this.limits.label} range response body.`)
    const bytes = Buffer.alloc(count)
    let received = 0
    try {
      while (received < count) {
        const { value, done } = await reader.read()
        if (done) {
          if (range || response.headers.has('content-length'))
            throw new Error(`Incomplete ${this.limits.label} range response.`)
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

export class AudioSample extends RangeSample {
  constructor(request: StoredFileRequest, size: number) {
    super(request, size, AUDIO_LIMITS)
  }
}
