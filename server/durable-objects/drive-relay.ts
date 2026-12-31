export class DriveRelay {
  private readonly pending = new Map<number, () => void>()

  constructor(private readonly state?: DurableObjectState) {}

  async alarm() {
    await this.state!.storage.deleteAll()
  }

  // [spec: upload-lines/pipeline] [spec: upload-lines/retry]
  async fetch(request: Request): Promise<Response> {
    if (!request.headers.has('X-Airtrove-Part')) return fetch(request)
    const part = Number(request.headers.get('X-Airtrove-Part'))
    const expiry = Number(request.headers.get('X-Airtrove-Expiry'))
    const headers = new Headers(request.headers)
    headers.delete('X-Airtrove-Part')
    headers.delete('X-Airtrove-Expiry')
    const storage = this.state!.storage
    const next = storage.kv.get<number>('next')
    if (request.method === 'POST') {
      if (!next || next < part) {
        if (this.pending.size) return new Response(null, { status: 503 })
        storage.kv.put('next', part)
      }
      await storage.setAlarm(expiry + 300_000)
      return new Response(null, { status: 204 })
    }
    if (!next) return fetch(new Request(request, { headers, redirect: 'manual' }))
    if (part < next) {
      await request.body?.pipeTo(new WritableStream())
      const etag = storage.kv.get<string>(`etag:${part}`)
      return etag === undefined
        ? new Response(null, { status: 409 })
        : new Response(null, { headers: etag ? { ETag: etag, 'Cache-Control': 'no-store, no-transform' } : {} })
    }
    if (this.pending.has(part)) return new Response(null, { status: 503 })

    const wait = async () => {
      let timer: ReturnType<typeof setTimeout>
      await new Promise<void>((resolve) => {
        this.pending.set(part, resolve)
        timer = setTimeout(resolve, 90_000)
      })
      clearTimeout(timer!)
    }
    try {
      if (part >= next + 4) {
        await wait()
        if (part >= storage.kv.get<number>('next')! + 4) return new Response(null, { status: 503 })
      }
      this.pending.set(part, () => {})
      const body = await request.arrayBuffer()
      if (storage.kv.get<number>('next') !== part) await wait()
      if (storage.kv.get<number>('next') !== part || request.signal.aborted || Date.now() >= expiry)
        return new Response(null, { status: 503 })
      const response = await fetch(request.url, {
        method: 'PUT',
        headers,
        body,
        redirect: 'manual',
        signal: AbortSignal.timeout(90_000),
      })
      if (response.ok) {
        storage.transactionSync(() => {
          storage.kv.put(`etag:${part}`, response.headers.get('ETag') ?? '')
          storage.kv.put('next', part + 1)
        })
        this.pending.get(part + 1)?.()
        this.pending.get(part + 4)?.()
      }
      return response
    } finally {
      this.pending.delete(part)
    }
  }
}
