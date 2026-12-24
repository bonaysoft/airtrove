import { INTERFACE_LANGUAGES, type InterfaceLanguage } from '@shared/types/identity'
import type { SignInBackdrop } from '@shared/types/views'
import { useQuery } from '@tanstack/react-query'
import { z } from 'zod'
import { authClient } from '@/shared/lib/auth-client'
import { applyAccountLanguage } from '@/shared/lib/interface-language'

export interface SessionUser {
  id: string
  name: string
  email: string | null
  image: string | null
  role: 'admin' | 'user'
  mustChangePassword: boolean
  interfaceLanguage: InterfaceLanguage | null
}

const sessionSchema = z.object({
  user: z
    .object({
      id: z.string().min(1),
      name: z.string(),
      email: z.string().nullable(),
      image: z.string().nullable(),
      role: z.enum(['admin', 'user']),
      mustChangePassword: z.boolean(),
      interfaceLanguage: z.enum(INTERFACE_LANGUAGES).nullable().catch(null),
    })
    .nullable(),
  expiresAt: z.string().datetime().optional(),
  setupRequired: z.boolean().optional(),
  passwordReset: z.enum(['email', 'administrator']),
})

export type SessionState = z.infer<typeof sessionSchema>

export const sessionQueryKey = ['identity-session'] as const

export function useSession() {
  return useQuery({
    queryKey: sessionQueryKey,
    queryFn: async () => {
      const session = await getSession()
      if (session.user) {
        session.user.interfaceLanguage = applyAccountLanguage(
          session.user.interfaceLanguage,
          !session.user.mustChangePassword,
        )
      }
      return session
    },
    staleTime: 30_000,
    retry: false,
  })
}

const backdropsSchema = z.object({
  items: z.array(z.object({ title: z.string(), backdropUrl: z.string().url(), logoUrl: z.string().url().nullable() })),
})

export function useSignInBackdrops(language: string) {
  return useQuery<SignInBackdrop[]>({
    queryKey: ['sign-in-backdrops', language] as const,
    queryFn: async () => {
      const response = await fetch(`/auth/backdrops?language=${encodeURIComponent(language)}`)
      if (!response.ok) return []
      return backdropsSchema.parse(await response.json()).items
    },
    staleTime: 60 * 60_000,
    retry: false,
  })
}

export async function getSession(): Promise<SessionState> {
  const response = await fetch('/auth/session', { credentials: 'include' })
  if (!response.ok) throw new Error('Failed to load the application session.')
  return sessionSchema.parse(await response.json())
}

export class AuthRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | undefined,
  ) {
    super(`Account request failed with ${status}${code ? ` (${code})` : ''}.`)
    this.name = 'AuthRequestError'
  }
}

async function postAuth(path: string, body: unknown): Promise<Response> {
  const response = await fetch(path, {
    method: 'POST',
    credentials: 'include',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!response.ok) {
    const problem = (await response.json().catch(() => ({}))) as { type?: string }
    throw new AuthRequestError(response.status, problem.type?.split('/').pop())
  }
  return response
}

export async function setUpAdministrator(account: { name: string; email: string; password: string }) {
  await postAuth('/auth/setup', account)
}

export async function chooseOwnPassword(password: string) {
  await postAuth('/auth/password/choose', { password })
}

const invitationSchema = z.object({
  memberId: z.string().min(1),
  name: z.string(),
  email: z.string(),
  expiresAt: z.string().datetime(),
})

export type OpenInvitation = z.infer<typeof invitationSchema>

export async function readInvitation(token: string): Promise<OpenInvitation | null> {
  const response = await fetch(`/auth/invitations/${encodeURIComponent(token)}`, { credentials: 'include' })
  if (response.status === 404) return null
  if (!response.ok) throw new AuthRequestError(response.status, undefined)
  return invitationSchema.parse(await response.json())
}

export async function acceptInvitation(token: string, password: string) {
  await postAuth(`/auth/invitations/${encodeURIComponent(token)}/password`, { password })
}

export async function signOut(): Promise<void> {
  const { error } = await authClient.signOut()
  if (error) throw new AuthRequestError(error.status, error.code)
}
