import type { DownloadProgressNotification, NodeToInstanceFrame } from './node-channel.gen'
import { type FrameValidator, validateNodeToInstance } from './node-channel-validators.gen.js'

export type * from './node-channel.gen'

export const NODE_PROTOCOL_VERSION = 2
export const RPC_PROTOCOL_VERSION = 2

export const DOWNLOAD_PROGRESS_METHOD: DownloadProgressNotification['method'] = 'airtrove.onDownloadProgress'

export function isDownloadProgress(frame: NodeToInstanceFrame): frame is DownloadProgressNotification {
  return 'method' in frame && frame.method === DOWNLOAD_PROGRESS_METHOD
}

export type ParsedFrame<T> = { ok: true; frame: T } | { ok: false; error: string }

export function parseNodeToInstance(text: string): ParsedFrame<NodeToInstanceFrame> {
  return parse<NodeToInstanceFrame>(text, validateNodeToInstance)
}

function parse<T>(text: string, validate: FrameValidator): ParsedFrame<T> {
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    return { ok: false, error: 'the frame is not JSON' }
  }
  if (validate(data)) return { ok: true, frame: data as T }
  const errors = validate.errors ?? []
  const first =
    errors
      .filter((error) => error.keyword !== 'const' && error.keyword !== 'anyOf')
      .sort((a, b) => b.instancePath.length - a.instancePath.length)[0] ?? errors[0]
  return { ok: false, error: `the frame breaks the channel schema at ${first?.instancePath || '/'}: ${first?.message}` }
}
