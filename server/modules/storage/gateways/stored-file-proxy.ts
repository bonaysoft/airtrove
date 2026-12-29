import type { RelayRegion } from '@shared/types/storage'
import type { StoredFileProxy, StoredFileRequest } from '../ports'
import { requestOverSocket, type SocketDial } from './socket-request'

const RESPONSE_HEADERS = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified']
const ROUND_START_MS = 3000
const ROUND_INTERVAL_MS = 3000
const GIVE_UP_MS = 15000

export type StoredFileDial = SocketDial

function isRedialableStatus(status: number): boolean {
  return status >= 520 && status <= 530
}

function isDriveCdn(url: string): boolean {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return false
  }
  if (parsed.protocol !== 'https:') return false
  const authority = /^https:\/\/([^/?#]*)/i.exec(url)?.[1] ?? ''
  if (authority.includes(':')) return false
  const host = parsed.hostname.toLowerCase()
  return host.endsWith('.drive.uc.cn') || host.endsWith('.drive.quark.cn')
}

function rawHost(url: string): string {
  const authority = /^https:\/\/([^/?#]+)/i.exec(url)?.[1] ?? ''
  const withoutUser = authority.includes('@') ? authority.slice(authority.lastIndexOf('@') + 1) : authority
  return withoutUser.split(':')[0]
}

function abortReason(signal: AbortSignal): Error {
  const reason: unknown = signal.reason
  if (reason instanceof Error) return reason
  return new DOMException('The operation was aborted', 'AbortError')
}

interface RaceInput {
  method: 'GET' | 'HEAD'
  signal?: AbortSignal
}

function raceDrive(
  input: RaceInput,
  request: StoredFileRequest,
  method: 'GET' | 'HEAD',
  headers: Headers,
  redirect: 'follow' | 'manual',
  fetchImpl: typeof fetch,
  dial: StoredFileDial,
  finalize: (upstream: Response, upstreamMethod: 'GET' | 'HEAD') => Promise<Response>,
): Promise<Response> {
  const startedAt = Date.now()
  const hostAsWritten = rawHost(request.url)
  const host = hostAsWritten.toLowerCase()
  return new Promise<Response>((resolve, reject) => {
    let settled = false
    let firstRoundStarted = false
    let roundTimer: ReturnType<typeof setTimeout> | undefined
    let giveUpTimer: ReturnType<typeof setTimeout> | undefined
    const fetchController = new AbortController()
    const dialControllers: AbortController[] = []
    let activeDials: AbortController[] = []
    const clearTimers = () => {
      if (roundTimer !== undefined) {
        clearTimeout(roundTimer)
        roundTimer = undefined
      }
      if (giveUpTimer !== undefined) {
        clearTimeout(giveUpTimer)
        giveUpTimer = undefined
      }
    }
    const abortAll = (except?: AbortController) => {
      for (const controller of [fetchController, ...dialControllers]) {
        if (controller !== except && !controller.signal.aborted) controller.abort()
      }
    }
    const removeInputAbort = () => {
      if (input.signal) input.signal.removeEventListener('abort', onInputAbort)
    }
    const onInputAbort = () => {
      if (settled) return
      settled = true
      clearTimers()
      abortAll()
      removeInputAbort()
      reject(abortReason(input.signal!))
    }
    if (input.signal) {
      if (input.signal.aborted) {
        reject(abortReason(input.signal))
        return
      }
      input.signal.addEventListener('abort', onInputAbort, { once: true })
    }
    const settle = (candidate: {
      response: Response
      method: 'GET' | 'HEAD'
      controller: AbortController
      source: 'fetch' | 'dial'
    }) => {
      if (settled) {
        void candidate.response.body?.cancel().catch(() => {})
        return
      }
      settled = true
      clearTimers()
      removeInputAbort()
      abortAll(candidate.controller)
      if (candidate.source === 'dial') {
        console.warn(
          JSON.stringify({
            event: 'stored_file.redialed',
            host,
            ms: Date.now() - startedAt,
            status: candidate.response.status,
          }),
        )
      }
      finalize(candidate.response, candidate.method).then(resolve, reject)
    }
    const beginRound = () => {
      if (settled) return
      if (roundTimer !== undefined) {
        clearTimeout(roundTimer)
        roundTimer = undefined
      }
      firstRoundStarted = true
      for (const active of activeDials) active.abort()
      activeDials = []
      for (const name of [hostAsWritten, hostAsWritten.toUpperCase()]) {
        const controller = new AbortController()
        dialControllers.push(controller)
        activeDials.push(controller)
        const signal = input.signal ? AbortSignal.any([input.signal, controller.signal]) : controller.signal
        dial({ url: request.url, headers: new Headers(headers), name }, signal).then(
          (response) => {
            if (settled) {
              void response.body?.cancel().catch(() => {})
              return
            }
            if (isRedialableStatus(response.status)) {
              void response.body?.cancel().catch(() => {})
              return
            }
            settle({ response, method: 'GET', controller, source: 'dial' })
          },
          () => {},
        )
      }
      scheduleNextRound()
    }
    const scheduleNextRound = () => {
      if (settled) return
      const delay = firstRoundStarted ? ROUND_INTERVAL_MS : ROUND_START_MS
      if (Date.now() - startedAt + delay >= GIVE_UP_MS) return
      roundTimer = setTimeout(() => {
        roundTimer = undefined
        beginRound()
      }, delay)
    }
    giveUpTimer = setTimeout(() => {
      if (settled) return
      settled = true
      clearTimers()
      removeInputAbort()
      abortAll()
      console.warn(JSON.stringify({ event: 'stored_file.unreachable', host, ms: Date.now() - startedAt }))
      resolve(new Response(null, { status: 504 }))
    }, GIVE_UP_MS)
    scheduleNextRound()
    const fetchSignal = input.signal ? AbortSignal.any([input.signal, fetchController.signal]) : fetchController.signal
    fetchImpl(request.url, {
      method,
      headers,
      redirect,
      signal: fetchSignal,
    }).then(
      (response) => {
        if (settled) {
          void response.body?.cancel().catch(() => {})
          return
        }
        if (isRedialableStatus(response.status)) {
          void response.body?.cancel().catch(() => {})
          if (!firstRoundStarted) beginRound()
          return
        }
        settle({ response, method, controller: fetchController, source: 'fetch' })
      },
      () => {
        if (settled) return
        if (!firstRoundStarted) beginRound()
      },
    )
  })
}

function requireRelay(relayFrom: ((region: RelayRegion) => typeof fetch) | undefined) {
  if (!relayFrom) throw new Error('The drive relay is not configured.')
  return relayFrom
}

export function createStoredFileProxy(
  fetchImpl: typeof fetch = (input, init) => globalThis.fetch(input, init),
  dial?: StoredFileDial,
  relayFrom?: (region: RelayRegion) => typeof fetch,
): StoredFileProxy {
  const finalize = async (
    input: { method: 'GET' | 'HEAD' },
    upstream: Response,
    upstreamMethod: 'GET' | 'HEAD',
  ): Promise<Response> => {
    if (upstream.status >= 300 && upstream.status < 400 && upstream.status !== 304) {
      await upstream.body?.cancel()
      return new Response(null, { status: 502 })
    }
    if (input.method === 'HEAD' && upstreamMethod === 'GET') await upstream.body?.cancel()
    const responseHeaders = new Headers()
    for (const name of RESPONSE_HEADERS) {
      const value = upstream.headers.get(name)
      if (value) responseHeaders.set(name, value)
    }
    if (responseHeaders.has('etag')) responseHeaders.set('cache-control', 'no-transform')
    return new Response(input.method === 'HEAD' ? null : upstream.body, {
      status: upstream.status,
      headers: responseHeaders,
    })
  }
  return {
    async fetch(request, input) {
      const headers = new Headers(request.headers)
      const redirect = Object.keys(request.headers).length === 0 ? 'follow' : 'manual'
      if (input.range) headers.set('Range', input.range)
      for (const [name, value] of Object.entries(input.conditions ?? {})) headers.set(name, value)
      const method = request.getOnly ? 'GET' : input.method
      if (request.relay || !dial || !isDriveCdn(request.url)) {
        const read = request.relay ? requireRelay(relayFrom)(request.relay) : fetchImpl
        const upstream = await read(request.url, {
          method,
          headers,
          redirect,
          ...(input.signal ? { signal: input.signal } : {}),
        })
        return finalize(input, upstream, method)
      }
      return raceDrive(input, request, method, headers, redirect, fetchImpl, dial, (upstream, upstreamMethod) =>
        finalize(input, upstream, upstreamMethod),
      )
    },
  }
}

export const storedFileProxy: StoredFileProxy = createStoredFileProxy(undefined, requestOverSocket)
