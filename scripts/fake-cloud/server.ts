import { createServer, type IncomingMessage, type RequestListener } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocketServer } from 'ws'
import { createFakeCloud, type FakeCloud } from './cloud'

const NODE_SESSION_PATH = '/v1/hosted-download/nodes/session'

export interface FakeCloudServer {
  cloud: FakeCloud
  close(): Promise<void>
}

export interface FakeCloudListeners {
  cloud: FakeCloud
  request: RequestListener
  upgrade(incoming: IncomingMessage, socket: Duplex, head: Buffer): void
  close(): void
}

export function fakeCloudListeners(origin: string, log = false): FakeCloudListeners {
  const cloud = createFakeCloud({ origin, hasHashCache: true })
  const request: RequestListener = async (incoming, outgoing) => {
    const chunks: Buffer[] = []
    for await (const chunk of incoming) chunks.push(chunk as Buffer)
    const headers = new Headers()
    for (const [name, value] of Object.entries(incoming.headers)) {
      if (typeof value === 'string') headers.set(name, value)
    }
    const request = new Request(new URL(incoming.url ?? '/', origin), {
      method: incoming.method,
      headers,
      body: incoming.method === 'GET' || incoming.method === 'HEAD' ? undefined : Buffer.concat(chunks),
    })
    const response = await cloud.handle(request)
    outgoing.writeHead(response.status, Object.fromEntries(response.headers))
    outgoing.end(Buffer.from(await response.arrayBuffer()))
    if (log) console.log(`${request.method} ${new URL(request.url).pathname} -> ${response.status}`)
  }
  const sockets = new WebSocketServer({ noServer: true })
  const upgrade = (incoming: IncomingMessage, socket: Duplex, head: Buffer) => {
    const token = /^Bearer\s+(.+)$/iu.exec(incoming.headers.authorization ?? '')?.[1]
    if (new URL(incoming.url ?? '/', origin).pathname !== NODE_SESSION_PATH || !token) {
      socket.destroy()
      return
    }
    sockets.handleUpgrade(incoming, socket, head, (ws) => {
      const channel = cloud.connectNode(token, (frame) => ws.send(JSON.stringify(frame)))
      ws.on('message', (data) => {
        try {
          channel.receive(JSON.parse(data.toString()))
        } catch {
        }
      })
      ws.on('close', () => channel.close())
      if (log) console.log(`node ${token} connected`)
    })
  }
  const close = () => {
    for (const client of sockets.clients) client.terminate()
    sockets.close()
  }
  return { cloud, request, upgrade, close }
}

export function startFakeCloudServer(port: number, log = false): Promise<FakeCloudServer> {
  const { cloud, request, upgrade, close } = fakeCloudListeners(`http://localhost:${port}`, log)
  const server = createServer(request)
  server.on('upgrade', upgrade)
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, () =>
      resolve({
        cloud,
        close: () =>
          new Promise((done) => {
            close()
            server.close(() => done())
          }),
      }),
    )
  })
}
