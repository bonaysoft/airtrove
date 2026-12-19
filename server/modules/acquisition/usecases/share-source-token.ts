export interface ShareSourceTokenClaims {
  downloadId: string
  downloaderId: string
  fileId: string
  filePath: string
  fileSizeBytes: number
  exp: number
}

export class InvalidShareSourceTokenError extends Error {
  constructor(message = 'The share source token is invalid or expired.') {
    super(message)
    this.name = 'InvalidShareSourceTokenError'
  }
}

const TOKEN_PREFIX = 'shs_'
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000

export async function issueShareSourceToken(
  secret: string,
  claims: Omit<ShareSourceTokenClaims, 'exp'>,
  nowMs = Date.now(),
  ttlMs = DEFAULT_TTL_MS,
): Promise<string> {
  const payload: ShareSourceTokenClaims & { purpose: 'share-source' } = {
    ...claims,
    exp: nowMs + ttlMs,
    purpose: 'share-source',
  }
  const encodedPayload = toBase64Url(new TextEncoder().encode(JSON.stringify(payload)))
  const signature = await sign(secret, encodedPayload)
  return `${TOKEN_PREFIX}${encodedPayload}.${signature}`
}

export async function verifyShareSourceToken(
  secret: string,
  token: string,
  nowMs = Date.now(),
): Promise<ShareSourceTokenClaims> {
  if (!token.startsWith(TOKEN_PREFIX)) {
    throw new InvalidShareSourceTokenError()
  }
  const rest = token.slice(TOKEN_PREFIX.length)
  const dot = rest.indexOf('.')
  if (dot <= 0 || rest.indexOf('.', dot + 1) !== -1) {
    throw new InvalidShareSourceTokenError()
  }
  const encodedPayload = rest.slice(0, dot)
  const providedSig = rest.slice(dot + 1)
  const expectedSig = await sign(secret, encodedPayload)
  if (!timingSafeEqual(providedSig, expectedSig)) {
    throw new InvalidShareSourceTokenError()
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(new TextDecoder().decode(fromBase64Url(encodedPayload)))
  } catch {
    throw new InvalidShareSourceTokenError()
  }
  if (!parsed || typeof parsed !== 'object') throw new InvalidShareSourceTokenError()
  const record = parsed as Record<string, unknown>
  if (
    record.purpose !== 'share-source' ||
    typeof record.downloadId !== 'string' ||
    typeof record.downloaderId !== 'string' ||
    typeof record.fileId !== 'string' ||
    typeof record.filePath !== 'string' ||
    typeof record.fileSizeBytes !== 'number' ||
    !Number.isSafeInteger(record.fileSizeBytes) ||
    record.fileSizeBytes < 0 ||
    typeof record.exp !== 'number' ||
    !Number.isFinite(record.exp)
  ) {
    throw new InvalidShareSourceTokenError()
  }
  if (record.exp <= nowMs) {
    throw new InvalidShareSourceTokenError('The share source token has expired.')
  }
  return {
    downloadId: record.downloadId,
    downloaderId: record.downloaderId,
    fileId: record.fileId,
    filePath: record.filePath,
    fileSizeBytes: record.fileSizeBytes,
    exp: record.exp,
  }
}

async function sign(secret: string, payload: string): Promise<string> {
  if (!secret || secret.length < 16) {
    throw new Error('Share source token signing secret is not configured.')
  }
  const keyBytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`share-source-token:v1:${secret}`))
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload))
  return toBase64Url(new Uint8Array(sig))
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replaceAll('=', '').replaceAll('+', '-').replaceAll('/', '_')
}

function fromBase64Url(value: string): Uint8Array {
  const padded = value
    .replaceAll('-', '+')
    .replaceAll('_', '/')
    .padEnd(Math.ceil(value.length / 4) * 4, '=')
  const binary = atob(padded)
  return Uint8Array.from(binary, (char) => char.charCodeAt(0))
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  }
  return diff === 0
}
