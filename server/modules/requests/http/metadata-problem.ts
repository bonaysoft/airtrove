import { problem, type RequestEnv } from '@server/kernel/http'
import type { Context } from 'hono'
import { metadataProblem } from '../domain/metadata-problem'

export function metadataProblemResponse<E extends RequestEnv>(
  c: Context<E>,
  error: { status: number; code?: string; message: string },
): Response | null {
  const failure = metadataProblem(error)
  return failure ? problem(c, failure.status, failure.type, failure.title, failure.detail) : null
}
