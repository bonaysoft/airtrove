export const NETEASE_PROFILE = {
  userId: 32953014,
  nickname: 'Listener',
  avatarUrl: 'https://p1.music.126.net/listener.jpg',
}

export interface FakeNetease {
  fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
  cookies: string[]
  deleteProfile(): void
}

export function fakeNetease(fallback?: (request: Request) => Promise<Response>): FakeNetease {
  const cookies: string[] = []
  let profileExists = true
  const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init)
    const url = new URL(request.url)
    if (!url.hostname.endsWith('music.163.com')) {
      return fallback ? fallback(request) : new Response(null, { status: 404 })
    }
    cookies.push(request.headers.get('cookie') ?? '')
    const detail = url.pathname.match(/^\/weapi\/v1\/user\/detail\/(\d+)$/)
    if (detail) {
      return detail[1] === String(NETEASE_PROFILE.userId) && profileExists
        ? json({ code: 200, profile: NETEASE_PROFILE })
        : json({ code: 404, message: 'user not found' })
    }
    if (url.pathname === '/eapi/cloudsearch/pc') {
      return json({
        code: 200,
        result: {
          userprofiles: [NETEASE_PROFILE, { userId: 2, nickname: 'Listener Two', avatarUrl: null }],
        },
      })
    }
    if (url.pathname === '/weapi/user/playlist') {
      return json({
        more: false,
        playlist: [
          { id: 9001, name: 'Morning', trackCount: 1, coverImgUrl: 'https://p1.music.126.net/morning.jpg' },
          { id: 9002, name: 'Evening', trackCount: 1, coverImgUrl: null },
        ],
      })
    }
    if (url.pathname === '/weapi/v6/playlist/detail') return json({ playlist: { trackIds: [{ id: 501 }] } })
    if (url.pathname === '/weapi/v3/song/detail') {
      return json({ songs: [{ id: 501, name: 'Sunrise', ar: [{ name: 'Band' }], dt: 200_000 }] })
    }
    return json({ code: 404 })
  }
  return { fetch, cookies, deleteProfile: () => (profileExists = false) }
}

function json(body: unknown) {
  return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } })
}
