interface RecordedRequest {
  url: URL
  method: string
  headers: Headers
  body: string
  redirect?: string
}

export function upstream(credential: string, ...responses: unknown[]) {
  const calls: RecordedRequest[] = []
  const request: typeof fetch = async (input, init) => {
    const next = responses.shift()
    const url = new URL(input instanceof Request ? input.url : input.toString())
    const body = init?.body ? await new Response(init.body).text() : ''
    calls.push({
      url,
      method: init?.method ?? 'GET',
      headers: new Headers(init?.headers),
      body,
      redirect: init?.redirect,
    })
    if (url.pathname === '/rest/2.0/pcs/superfile2' && !init?.body) return new Response(null, { status: 400 })
    if (next instanceof Error) throw next
    return next instanceof Response ? next : Response.json(next)
  }
  return { calls, context: { bucket: 'ignored.example', credential, fetch: request } }
}

export const combined = JSON.stringify({ accessToken: 'private-access-token', cookie: 'SID=private-session' })
