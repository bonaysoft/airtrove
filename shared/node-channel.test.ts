import { describe, expect, it } from 'vitest'
import { parseNodeToInstance } from './node-channel'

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
