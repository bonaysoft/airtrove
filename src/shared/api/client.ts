import type { PageOfItems } from '@shared/types/common'
export class ApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly problem?: Record<string, unknown>,
  ) {
    super(message)
    this.name = 'ApiError'
  }

  get problemType(): string | undefined {
    const type = this.problem?.type
    return typeof type === 'string' ? type.split('/').pop() : undefined
  }
}

async function apiError(response: Response, fallbackMessage: string): Promise<ApiError> {
  try {
    const payload = (await response.clone().json()) as { detail?: string }
    return new ApiError(payload.detail || fallbackMessage, response.status, payload as Record<string, unknown>)
  } catch {
    return new ApiError(fallbackMessage, response.status)
  }
}

export async function apiResponse(path: string, fallbackMessage: string, init?: RequestInit): Promise<Response> {
  const response = await fetch(path, {
    ...init,
    credentials: 'include',
    headers: {
      ...(init?.body ? { 'content-type': 'application/json' } : {}),
      ...init?.headers,
    },
  })

  if (!response.ok) {
    throw await apiError(response, fallbackMessage)
  }

  return response
}

export async function apiRequest<T>(path: string, fallbackMessage: string, init?: RequestInit): Promise<T> {
  const response = await apiResponse(path, fallbackMessage, init)
  if (response.status === 204) return undefined as T
  return response.json() as Promise<T>
}

export interface ApiPage<T> {
  items: T[]
  degraded?: boolean
  pagination: { page: number; pageSize: number; totalItems?: number; totalPages?: number }
}

export async function apiResourcePage<T>(path: string, message: string) {
  const response = await apiRequest<ApiPage<T>>(path, message)
  return {
    results: response.items,
    ...(response.degraded !== undefined && { degraded: response.degraded }),
    page: response.pagination.page,
    totalPages:
      response.pagination.totalPages ??
      response.pagination.page + Number(response.items.length === response.pagination.pageSize),
    totalResults:
      response.pagination.totalItems ??
      (response.pagination.page - 1) * response.pagination.pageSize + response.items.length,
  }
}

export function query(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) search.set(key, String(value))
  }
  const value = search.toString()
  return value ? `?${value}` : ''
}

export function jsonBody(input: unknown): RequestInit {
  return {
    method: 'POST',
    body: JSON.stringify(input),
  }
}

export function mergePatch(input: unknown): RequestInit {
  return {
    method: 'PATCH',
    body: JSON.stringify(input),
    headers: { 'content-type': 'application/merge-patch+json' },
  }
}

export function apiPage<T>(path: string, page: number, fallbackMessage: string, pageSize?: number) {
  const separator = path.includes('?') ? '&' : '?'
  return apiRequest<PageOfItems<T>>(`${path}${separator}${query({ page, pageSize }).slice(1)}`, fallbackMessage)
}

export function nextPage(page: PageOfItems<unknown>): number | undefined {
  return page.pagination.page < page.pagination.totalPages ? page.pagination.page + 1 : undefined
}

export async function apiEveryPage<T>(load: (page: number) => Promise<PageOfItems<T>>): Promise<T[]> {
  const items: T[] = []
  for (let page: number | undefined = 1; page !== undefined; ) {
    const result = await load(page)
    items.push(...result.items)
    page = nextPage(result)
  }
  return items
}

export function pagedItems<T>(data: { pages: PageOfItems<T>[] }) {
  return {
    items: data.pages.flatMap((page) => page.items),
    totalItems: data.pages.at(-1)?.pagination.totalItems ?? 0,
  }
}
