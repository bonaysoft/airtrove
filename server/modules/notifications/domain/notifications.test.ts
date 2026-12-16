import { NOTIFICATION_EVENTS } from '@shared/types/notifications'
import { describe, expect, it } from 'vitest'
import {
  inboxLink,
  isMemberEvent,
  maskSecret,
  maskSecrets,
  mergeChannelConfig,
  mergeEpisodes,
  NotificationConfigError,
  normalizeChannelConfig,
  renderNotification,
  splitChannelConfig,
} from './notifications'

describe('notification channel settings', () => {
  it('keeps the fields a kind uses, trimmed, and requires the rest', () => {
    expect(normalizeChannelConfig('telegram', { botToken: ' 1:ab ', chatId: '-100', url: 'https://x.test' })).toEqual({
      botToken: '1:ab',
      chatId: '-100',
    })
    expect(() => normalizeChannelConfig('telegram', { botToken: '1:ab' })).toThrow(NotificationConfigError)
    expect(normalizeChannelConfig('ntfy', { topic: 'alerts', serverUrl: '' })).toEqual({ topic: 'alerts' })
    expect(normalizeChannelConfig('webhook', { url: 'https://hooks.test/a', secret: 's' })).toEqual({
      url: 'https://hooks.test/a',
      secret: 's',
    })
  })

  it('refuses addresses that are not http(s) URLs or email addresses', () => {
    expect(() => normalizeChannelConfig('discord', { url: 'ftp://x.test' })).toThrow('url must be an http(s) URL.')
    expect(() => normalizeChannelConfig('webhook', { url: 'not a url' })).toThrow(NotificationConfigError)
    expect(() => normalizeChannelConfig('bark', { deviceKey: 'k', serverUrl: 'javascript:alert(1)' })).toThrow()
    expect(() => normalizeChannelConfig('email', { email: 'nobody' })).toThrow('email is not an email address.')
    expect(normalizeChannelConfig('email', { email: 'a@b.test' })).toEqual({ email: 'a@b.test' })
  })
})

describe('notification messages', () => {
  const film = { title: 'Dune', year: '2021' }
  const season = { title: '三体', seasonNumber: 1 }

  it('writes every event in Chinese and English', () => {
    const events = ['test', ...NOTIFICATION_EVENTS] as const
    for (const event of events) {
      for (const language of ['zh', 'en'] as const) {
        const message = renderNotification(event, film, language)
        expect(message.title.length).toBeGreaterThan(0)
        expect(message.text.length).toBeGreaterThan(0)
      }
    }
    expect(renderNotification('request-completed', season, 'zh').text).toBe('《三体》第 1 季已经入库，可以看了。')
    expect(renderNotification('request-completed', film, 'en').text).toBe('Dune is in the library and ready to watch.')
    expect(renderNotification('request-pending', { ...film, requester: 'Alice' }, 'zh').text).toBe(
      'Alice请求了《Dune》，等你审批。',
    )
  })

  it("names a followed author's new book that is being got [spec: follows/author-new-books]", () => {
    expect(renderNotification('new-book', { title: '三体', author: '刘慈欣' }, 'zh')).toEqual({
      title: '关注的作者有新书',
      text: '刘慈欣出了新书《三体》，已开始获取。',
    })
    expect(renderNotification('new-book', { title: 'Tales', author: 'Le Guin' }, 'en')).toEqual({
      title: 'New book',
      text: 'Le Guin has a new book, Tales. It is being got.',
    })
    expect(renderNotification('new-book', { title: 'X' }, 'en').text).toBe(
      'An author you follow has a new book, X. It is being got.',
    )
  })

  it('names the new works a follow found, or the season that began airing [spec: notifications/new-works]', () => {
    expect(
      renderNotification('new-works', { title: 'Radiohead', followed: 'artist', count: 2, works: ['A', 'B'] }, 'zh'),
    ).toEqual({ title: '关注的艺人有新作', text: 'Radiohead有 2 部新作：《A》、《B》。' })
    expect(
      renderNotification('new-works', { title: 'Le Guin', followed: 'author', count: 1, works: ['Tales'] }, 'en'),
    ).toEqual({ title: 'New books', text: 'Le Guin has 1 new work: Tales.' })
    expect(renderNotification('new-works', { title: '三体', followed: 'series', seasonNumber: 2 }, 'zh')).toEqual({
      title: '追的剧有新一季',
      text: '《三体》第 2 季开播了。',
    })
    expect(renderNotification('new-works', { title: 'Dune', followed: 'series', seasonNumber: 3 }, 'en').text).toBe(
      'Dune season 3 has started airing.',
    )
  })

  it('gives the full count and lists the first five works when more than five are new [spec: notifications/new-works-over-five]', () => {
    const five = ['A', 'B', 'C', 'D', 'E']
    expect(
      renderNotification('new-works', { title: 'Le Guin', followed: 'author', count: 21, works: five }, 'en'),
    ).toEqual({
      title: 'New books',
      text: 'Le Guin has 21 new works: A, B, C, D, E and 16 more.',
    })
    expect(
      renderNotification('new-works', { title: 'Le Guin', followed: 'author', count: 21, works: five }, 'zh'),
    ).toEqual({
      title: '关注的作者有新书',
      text: 'Le Guin有 21 部新作：《A》、《B》、《C》、《D》、《E》和另外 16 部。',
    })
    expect(
      renderNotification('new-works', { title: 'Radiohead', followed: 'artist', works: [...five, 'F'] }, 'en'),
    ).toEqual({
      title: 'New releases',
      text: 'Radiohead has 6 new works: A, B, C, D, E and 1 more.',
    })
    expect(
      renderNotification('new-works', { title: 'Radiohead', followed: 'artist', works: [...five, 'F'] }, 'zh').text,
    ).toBe('Radiohead有 6 部新作：《A》、《B》、《C》、《D》、《E》和另外 1 部。')
    expect(
      renderNotification('new-works', { title: 'Radiohead', followed: 'artist', count: 5, works: five }, 'en').text,
    ).toBe('Radiohead has 5 new works: A, B, C, D, E.')
    expect(
      renderNotification('new-works', { title: 'Radiohead', followed: 'artist', count: 5, works: five }, 'zh').text,
    ).toBe('Radiohead有 5 部新作：《A》、《B》、《C》、《D》、《E》。')
    expect(renderNotification('new-works', { title: 'Le Guin', followed: 'author', count: 3 }, 'en').text).toBe(
      'Le Guin has 3 new works.',
    )
    expect(renderNotification('new-works', { title: 'Le Guin', followed: 'author', count: 3 }, 'zh').text).toBe(
      'Le Guin有 3 部新作。',
    )
    expect(renderNotification('new-works', { followed: 'artist' }, 'en').text).toBe(
      'Someone you follow has 1 new work.',
    )
    expect(renderNotification('new-works', { followed: 'artist' }, 'zh').text).toBe('你关注的人有 1 部新作。')
    expect(
      renderNotification('new-works', { title: 'Le Guin', followed: 'author', works: ['A', 'B'] }, 'en').text,
    ).toBe('Le Guin has 2 new works: A, B.')
  })

  it('names the reason, the episodes and the failing subject', () => {
    expect(renderNotification('request-rejected', { ...film, reason: '画质不好' }, 'zh').text).toBe(
      '《Dune》的请求被拒绝了：画质不好',
    )
    expect(renderNotification('request-rejected', film, 'en').text).toBe('Your request for Dune was declined.')
    expect(renderNotification('new-episode', { ...season, episodes: [3, 4] }, 'zh').text).toBe(
      '《三体》第 1 季 第 3、4 集已经入库。',
    )
    expect(renderNotification('new-episode', { ...season, episodes: [3] }, 'en').text).toBe(
      '三体 season 1 episode 3 arrived in the library.',
    )
    expect(renderNotification('new-episode', { ...season, episodes: [3, 5] }, 'en').text).toContain('episodes 3, 5')
    expect(renderNotification('new-episode', season, 'zh').text).toContain('的新集')
    expect(renderNotification('new-episode', season, 'en').text).toContain(': new episodes')
    expect(renderNotification('download-failed', { ...film, reason: 'no peers' }, 'en').text).toBe(
      'Dune failed to download: no peers',
    )
    expect(renderNotification('download-failed', { ...film, reason: 'no peers' }, 'zh').text).toBe(
      '《Dune》下载失败：no peers',
    )
    expect(renderNotification('health', { subject: { kind: 'storage', name: 'Drive', percent: 93 } }, 'zh')).toEqual({
      title: '存储快满了',
      text: '存储「Drive」已用 93%，快满了。',
    })
    expect(renderNotification('health', { subject: { kind: 'indexer', name: 'Knaben' } }, 'en').title).toBe(
      'Indexer unreachable',
    )
    expect(renderNotification('health', { subject: { kind: 'indexer', name: 'Knaben' } }, 'zh').title).toBe(
      '索引器连不上',
    )
    expect(renderNotification('health', { subject: { kind: 'node', name: 'NAS' } }, 'en').title).toBe('Node offline')
    expect(renderNotification('health', { subject: { kind: 'node', name: 'NAS' } }, 'zh').text).toContain('「NAS」')
    expect(renderNotification('health', { subject: { kind: 'storage', name: 'D' } }, 'en').text).toContain('90%')
    const scan = { path: '/films', scan: { added: 3, updated: 1, unidentified: 4, failed: 0 } }
    expect(renderNotification('storage-scan-finished', scan, 'en').text).toBe(
      "The scan of /films added 3, updated 1 and failed 0 file(s). 4 could not be identified; match them in the scan's results.",
    )
    expect(renderNotification('storage-scan-finished', scan, 'zh').text).toBe(
      '扫描 /films 新增 3 个、更新 1 个、失败 0 个，4 个没认出来，去扫描结果里手动匹配。',
    )
    expect(renderNotification('request-approved', film, 'en').text).toBe(
      'Your request for Dune was approved; Airtrove is getting it now.',
    )
    expect(
      renderNotification('list-sync-finished', { title: 'Letterboxd watchlist', reason: 'Not found' }, 'en'),
    ).toEqual({
      title: 'Sync failed',
      text: 'Letterboxd watchlist failed to sync: Not found',
    })
    expect(
      renderNotification('list-sync-finished', { title: 'Trakt · alice', sync: { added: 2, requested: 1 } }, 'zh').text,
    ).toBe('「Trakt · alice」同步完成，新增 2 部，请求 1 部。')
    expect(renderNotification('connector-expired', { title: 'Trakt · alice' }, 'zh').title).toBe('账号需要重新连接')
    expect(
      renderNotification(
        'background-task-failed',
        { task: 'check-subscriptions', steps: ['check-subscriptions'] },
        'en',
      ).text,
    ).toBe('A background task run by hand failed: 1 step went wrong. See Background tasks.')
  })
})

describe('notification rules', () => {
  it('merges the episodes of a waiting new-episode notification, in order and once each', () => {
    expect(mergeEpisodes({ title: 'X', episodes: [3] }, { title: 'X', episodes: [5, 3, 4] })).toEqual({
      title: 'X',
      episodes: [3, 4, 5],
    })
  })

  it('tells member events from administrator events', () => {
    expect(isMemberEvent('request-completed')).toBe(true)
    expect(isMemberEvent('health')).toBe(false)
  })
})

describe('channel credentials', () => {
  it('splits the credentials of a kind from its plain settings', () => {
    expect(splitChannelConfig('ntfy', { topic: 't', serverUrl: 'https://n.test', token: 'tk' })).toEqual({
      plain: { topic: 't', serverUrl: 'https://n.test' },
      secrets: { token: 'tk' },
    })
    expect(splitChannelConfig('webhook', { url: 'https://h.test', secret: 's' })).toEqual({
      plain: { url: 'https://h.test' },
      secrets: { secret: 's' },
    })
    expect(splitChannelConfig('discord', { url: 'https://d.test/x' }).plain).toEqual({})
  })

  it('masks a credential to its last four characters, and a short one entirely', () => {
    expect(maskSecret('123456:ABCDEFghijkl')).toBe('••••ijkl')
    expect(maskSecret('short')).toBe('••••')
    expect(maskSecrets({ botToken: 'abcdefghijk', deviceKey: 'k' })).toEqual({
      botToken: '••••hijk',
      deviceKey: '••••',
    })
  })

  it('keeps a stored credential an update leaves empty or sends back masked', () => {
    const stored = { botToken: 'real-token', chatId: '-1' }
    expect(mergeChannelConfig('telegram', stored, { botToken: '', chatId: '-2' })).toEqual({
      botToken: 'real-token',
      chatId: '-2',
    })
    expect(mergeChannelConfig('telegram', stored, { botToken: '••••oken' })).toEqual(stored)
    expect(mergeChannelConfig('telegram', stored, { botToken: 'new', chatId: '' })).toEqual({
      botToken: 'new',
      chatId: '',
    })
  })
})

describe('the page an inbox message opens', () => {
  it('opens the page each event is about, for whom it is about', () => {
    const links = Object.fromEntries(NOTIFICATION_EVENTS.map((event) => [event, inboxLink(event, {}, false)]))
    expect(links).toEqual({
      'request-pending': '/admin/requests',
      'request-approved': '/requests',
      'request-completed': '/requests',
      'request-rejected': '/requests',
      'new-episode': '/requests',
      'new-book': '/books/saved',
      'new-works': '/music/saved',
      'list-sync-finished': '/settings#imports',
      'connector-expired': '/settings#imports',
      'fulfilment-failed': '/admin/requests',
      'download-failed': '/requests',
      health: '/admin/downloaders',
      'storage-scan-finished': '/admin/storages',
      'metadata-refresh-finished': '/admin/media-sources',
      'background-task-failed': '/admin/background-tasks',
    })
    expect(inboxLink('download-failed', {}, true)).toBe('/admin/downloaders')
    expect(inboxLink('new-works', { followed: 'series' }, false)).toBe('/films/saved')
    expect(inboxLink('new-works', { followed: 'author' }, false)).toBe('/books/saved')
    expect(inboxLink('health', { subject: { kind: 'storage', name: 'NAS' } }, true)).toBe('/admin/storages')
    expect(inboxLink('health', { subject: { kind: 'indexer', name: 'Knaben' } }, true)).toBe('/admin/indexers')
  })

  it('says how a sync went, or why it failed, in either language', () => {
    expect(renderNotification('list-sync-finished', { title: 'Top', reason: 'down' }, 'zh').text).toBe(
      '「Top」同步失败：down',
    )
    expect(renderNotification('list-sync-finished', { reason: 'down' }, 'en').title).toBe('Sync failed')
  })
})
