import { calculateJwkThumbprint, exportJWK, generateKeyPair, SignJWT } from 'jose'
import { expect } from 'vitest'

export type ApiFetch = (path: string, init?: RequestInit & { cookie?: string }) => Response | Promise<Response>

export interface NodeKey {
  privateKey: CryptoKey
  publicJwk: { kty: 'OKP'; crv: 'Ed25519'; x: string }
  thumbprint: string
}

export async function nodeKey(): Promise<NodeKey> {
  const { privateKey, publicKey } = await generateKeyPair('EdDSA', { crv: 'Ed25519' })
  const { kty, crv, x } = await exportJWK(publicKey)
  const publicJwk = { kty: kty as 'OKP', crv: crv as 'Ed25519', x: x as string }
  return { privateKey, publicJwk, thumbprint: await calculateJwkThumbprint(publicJwk) }
}

export function nodeProof(
  key: NodeKey,
  method: string,
  url: string,
  iat = Math.floor(Date.now() / 1000),
  claims: { ath?: string } = {},
) {
  return new SignJWT({ htm: method, htu: url, jti: crypto.randomUUID(), iat, ...claims })
    .setProtectedHeader({ typ: 'dpop+jwt', alg: 'EdDSA', jwk: key.publicJwk })
    .sign(key.privateKey)
}

export async function connectNode(
  apiFetch: ApiFetch,
  adminCookie: string,
  downloaderId: string,
  origin = 'https://app.test',
  nodeKeyPair?: NodeKey,
): Promise<Response> {
  const issued = await apiFetch(`/api/downloaders/${downloaderId}/join-codes`, { method: 'POST', cookie: adminCookie })
  expect(issued.status).toBe(201)
  const { joinCode } = (await issued.json()) as { joinCode: string }
  const key = nodeKeyPair ?? (await nodeKey())
  const joined = await apiFetch('/api/downloaders/joins', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      DPoP: await nodeProof(key, 'POST', `${origin}/api/downloaders/joins`),
    },
    body: JSON.stringify({ joinCode, nodePublicKey: key.publicJwk }),
  })
  expect(joined.status).toBe(201)
  const sessionPath = `/api/downloaders/${downloaderId}/session`
  return apiFetch(sessionPath, {
    headers: { Upgrade: 'websocket', DPoP: await nodeProof(key, 'GET', `${origin}${sessionPath}`) },
  })
}
