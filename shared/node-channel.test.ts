import { describe, expect, it } from 'vitest'
import { isDownloadProgress, type NodeToInstanceFrame, parseNodeToInstance } from './node-channel'

describe('parseNodeToInstance', () => {
  it('accepts progress with its speeds, and from an older node that leaves a zero speed out', () => {
    const current = { type: 'task.progress', downloadId: 'dl', downloadedBytes: 4, downloadBps: 0, storageUploadBps: 0 }
    expect(parseNodeToInstance(JSON.stringify(current))).toEqual({ ok: true, frame: current })
    const older = { type: 'task.progress', downloadId: 'dl', downloadedBytes: 4 }
    expect(parseNodeToInstance(JSON.stringify(older))).toEqual({ ok: true, frame: older })
  })

  it('accepts fields a newer node adds, and answers and notifications of the RPC', () => {
    expect(parseNodeToInstance('{"type":"worker.hello","protocolVersion":3,"future":true}').ok).toBe(true)
    expect(parseNodeToInstance('{"jsonrpc":"2.0","id":"c1","result":[[{"status":"active"}]]}').ok).toBe(true)
    expect(parseNodeToInstance('{"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"Parse error"}}').ok).toBe(
      true,
    )
    expect(
      parseNodeToInstance('{"jsonrpc":"2.0","method":"aria2.onDownloadStart","params":[{"gid":"bd58049c015e70db"}]}')
        .ok,
    ).toBe(true)
  })

  it('names what breaks the schema, and refuses what is not JSON', () => {
    expect(parseNodeToInstance('{"type":"task.progress","downloadId":"dl","downloadBps":"fast"}')).toEqual({
      ok: false,
      error: 'the frame breaks the channel schema at /downloadBps: must be integer',
    })
    expect(parseNodeToInstance('{"type":"task.unknown"}')).toMatchObject({ ok: false })
    expect(parseNodeToInstance('{"type":"worker.hello"')).toEqual({ ok: false, error: 'the frame is not JSON' })
  })
})

describe('isDownloadProgress', () => {
  const progress = {
    gid: 'bd58049c015e70db',
    status: 'active',
    totalLength: '16',
    completedLength: '4',
    uploadLength: '0',
    downloadSpeed: '9',
    uploadSpeed: '0',
    connections: '7',
    numSeeders: '3',
    airtrove: { downloadId: 'dl', stage: 'downloading', storageUploadedLength: '0', storageUploadSpeed: '0' },
  }

  it('tells a progress notification from aria2’s own notifications', () => {
    const frame = (text: string) => {
      const parsed = parseNodeToInstance(text)
      if (!parsed.ok) throw new Error(parsed.error)
      return parsed.frame as NodeToInstanceFrame
    }
    expect(
      isDownloadProgress(
        frame(JSON.stringify({ jsonrpc: '2.0', method: 'airtrove.onDownloadProgress', params: [progress] })),
      ),
    ).toBe(true)
    expect(
      isDownloadProgress(
        frame('{"jsonrpc":"2.0","method":"aria2.onDownloadStart","params":[{"gid":"bd58049c015e70db"}]}'),
      ),
    ).toBe(false)
    expect(isDownloadProgress(frame('{"type":"task.claim","downloadId":"dl"}'))).toBe(false)
  })

  it('drops a progress notification that breaks its shape rather than taking it as an aria2 notification', () => {
    const broken = { jsonrpc: '2.0', method: 'airtrove.onDownloadProgress', params: [{ gid: 'bd58049c015e70db' }] }
    expect(parseNodeToInstance(JSON.stringify(broken)).ok).toBe(false)
  })
})
