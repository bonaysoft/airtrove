const profile = {
  externalAccountId: '32953014',
  displayName: 'Listener',
  avatarUrl: 'https://p1.music.126.net/listener.jpg',
}

export type FakeMusicIndex = ReturnType<typeof fakeMusicIndex>
export function fakeMusicIndex() {
  let exists = true
  const cookies: string[] = []
  const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    const url = new URL(request.url)
    if (url.origin !== 'https://index.test' || request.headers.get('authorization') !== 'Bearer test-key')
      return new Response(null, { status: 401 })
    cookies.push(request.headers.get('cookie') ?? '')
    if (url.pathname === '/v1/netease/profiles') {
      const { input } = (await request.json()) as { input: string }
      return Response.json(
        !exists || input === '404'
          ? []
          : input === 'Listener'
            ? [profile, { ...profile, externalAccountId: '2' }]
            : [profile],
      )
    }
    if (url.pathname === '/v1/netease/playlists')
      return Response.json(
        ['Morning', 'Evening'].map((title, i) => ({
          externalId: String(9001 + i),
          title,
          description: null,
          coverUrl: null,
          ownerName: null,
          trackCount: 1,
          remoteUpdatedAt: null,
        })),
      )
    if (url.pathname === '/v1/netease/tracks')
      return Response.json([
        {
          provider: 'netease',
          externalId: '501',
          mediaKey: 'netease:track:501',
          title: 'Sunrise',
          artists: ['Band'],
          release: null,
          coverUrl: null,
          durationMs: 200000,
          isrcs: [],
        },
      ])
    if (url.pathname === '/v1/netease/releases') return Response.json([])
    return new Response(null, { status: 404 })
  }
  return {
    fetch,
    cookies,
    deleteProfile: () => {
      exists = false
    },
  }
}
