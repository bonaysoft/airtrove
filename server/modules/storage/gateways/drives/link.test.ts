import { describe, expect, it } from 'vitest'
import { parseShareLink } from './link'

describe('provider-bound shares [spec: cloud-drives/copy]', () => {
  it.each([
    ['quark', 'pan.quark.cn/s/abc?pwd=1234'],
    ['115', '115.com/s/abc#1234'],
    ['115', '115cdn.com/s/abc?password=1234'],
    ['115', 'anxia.com/s/abc?receive_code=1234'],
    ['aliyundrive', 'www.alipan.com/s/abc?pwd=1234'],
    ['aliyundrive', 'www.aliyundrive.com/s/abc?pwd=1234'],
    ['baidu', 'pan.baidu.com/s/abc?pwd=1234'],
    ['123pan', 'www.123pan.com/s/abc?pwd=1234'],
    ['123pan', '123pan.cn/s/abc?pwd=1234'],
    ['123pan', '123684.com/s/abc?pwd=1234'],
    ['123pan', '123865.com/s/abc?pwd=1234'],
    ['123pan', '123912.com/s/abc?pwd=1234'],
    ['tianyi', 'cloud.189.cn/t/abc（访问码：1234）'],
    ['tianyi', 'cloud.189.cn/t/abc/?accessCode=1234'],
    ['tianyi', 'cloud.189.cn/#/t/abc(访问码:1234)'],
    ['tianyi', 'cloud.189.cn#/t/abc(访问码:1234)'],
    ['tianyi', 'cloud.189.cn?pwd=1234#/t/abc'],
    ['tianyi', 'cloud.189.cn/web/share?code=abc&accessCode=1234'],
    ['mobile', 'yun.139.com/shareweb/#/w/i/abc?pwd=1234'],
    ['mobile', 'yun.139.com/shareweb#/w/i/abc/?pwd=1234'],
    ['mobile', 'caiyun.139.com/w/i/abc?pwd=1234'],
    ['mobile', 'caiyun.139.com/m/i?abc&pwd=1234'],
    ['mobile', 'caiyun.feixin.10086.cn/abc?pwd=1234'],
    ['uc', 'drive.uc.cn/s/abc?pass_code=1234'],
    ['pikpak', 'mypikpak.com/s/abc/subFolder?pwd=1234'],
    ['pikpak', 'mypikpak.com/s/abc/?pwd=1234'],
    ['guangya', 'guangyapan.com/s/abc?shareCode=1234'],
    ['xunlei', 'pan.xunlei.com/s/abc?提取码：1234'],
  ])('recognizes %s while retaining only the share identifier and code (%#)', (kind, path) => {
    expect(parseShareLink(`https://${path}`)).toEqual({ kind, code: 'abc', passcode: '1234' })
  })
  it('rejects unknown domains, credentials, invalid paths and malformed secrets', () => {
    for (const raw of [
      '',
      'ftp://115.com/s/abc',
      'https://bad:pw@115.com/s/abc',
      'https://115.com:3000/s/abc',
      'https://115.com.test/s/abc',
      'https://115.com/a/../s/abc',
      'https://115.com/s/ab',
      'https://115.com/s/abc/more',
      'https://cloud.189.cn/t/%xx',
      'https://caiyun.139.com/m/i?url=bad',
      'https://115.com/s/a\\bc',
    ])
      expect(parseShareLink(raw)).toBeNull()
    expect(parseShareLink('https://115.com/s/abc', '<unsafe>')).toBeNull()
    expect(parseShareLink('https://115.com/s/abc?apikey=other')).toEqual({ kind: '115', code: 'abc' })
    expect(parseShareLink('https://115.com/s/abc?pwd=111', ' 2222 ')).toEqual({
      kind: '115',
      code: 'abc',
      passcode: '2222',
    })
  })
})

describe('untrusted share links', () => {
  it('accepts a pasted link with ordinary whitespace, default ports and a case-sensitive id', () => {
    expect(parseShareLink('  HTTP://WWW.115.COM:80/s/X_y-z/  ')).toEqual({ kind: '115', code: 'X_y-z' })
    expect(parseShareLink('https://pan.quark.cn:443/s/ABC?pwd=Ab09')).toEqual({
      kind: 'quark',
      code: 'ABC',
      passcode: 'Ab09',
    })
    expect(parseShareLink('https://yun.139.com/shareweb#/w/i/abc')).toEqual({ kind: 'mobile', code: 'abc' })
  })

  it('requires the exact provider route, including inside a fragment', () => {
    for (const path of [
      'pan.www.quark.cn/s/abc',
      'pan.quark.cn/unrelated/s/abc',
      'cloud.189.cn/prefix/t/abc',
      'cloud.189.cn/t/abc/more',
      'cloud.189.cn/#/t/abc!',
      'mypikpak.com/foo/s/abc',
      'mypikpak.com/s/abc/folder/extra',
      'yun.139.com/prefix/shareweb/#/w/i/abc',
      'yun.139.com/shareweb/#/w/i/abc/other',
      'caiyun.139.com/prefix/w/i/abc',
      'caiyun.139.com/w/i/abc/other',
      'caiyun.feixin.10086.cn/prefix/abc',
      'caiyun.feixin.10086.cn/abc/other',
    ])
      expect(parseShareLink(`https://${path}`), path).toBeNull()
  })

  it('refuses ambiguous authority, hidden control characters and normalized traversal', () => {
    for (const raw of [
      'otherhttps://115.com/s/abc',
      'https:115.com/s/abc',
      'https:///115.com/s/abc',
      'https://@115.com/s/abc',
      'https://%31%315.com/s/abc',
      'https://pan.quarK.cn/s/abc',
      'https://115.com:65536/s/abc',
      'https://11\t5.com/s/abc',
      'https://115.com/s/ab\nc',
      'https://115.com/s/abc/.  ',
      'https://115.com/s/abc/%2e?pwd=312',
      'https://115.com/s/abc/.#312',
      'https://115.com/dir/%2E./s/abc',
      'https://cloud.189.cn/t%2Fabc',
      'https://cloud.189.cn/web/share?code=abc&code=xyz',
    ])
      expect(parseShareLink(raw), raw).toBeNull()
  })

  it('preserves only complete, valid access codes and rejects invalid explicit overrides', () => {
    const url = 'https://pan.xunlei.com/s/abc'
    const without = { kind: 'xunlei', code: 'abc' }
    for (const suffix of ['?前提取码:1234', '?提取码:1234!', '?pwd=12', '?pwd=K12', '#not-a-code']) {
      expect(parseShareLink(url + suffix)).toEqual(without)
    }
    expect(parseShareLink('https://yun.139.com/shareweb/#/w/i/abc?pwd=123?other')).toEqual({
      kind: 'mobile',
      code: 'abc',
    })
    expect(parseShareLink(url, 'x'.repeat(12))).toEqual({ ...without, passcode: 'x'.repeat(12) })
    for (const passcode of ['ab', 'x'.repeat(13), '.123', '123.', 'ſ12']) {
      expect(parseShareLink(`${url}?pwd=1234`, passcode)).toBeNull()
    }
    const longest = 'a'.repeat(128)
    expect(parseShareLink(`https://115.com/s/${longest}`)).toEqual({ kind: '115', code: longest })
    expect(parseShareLink(`https://115.com/s/${longest}x`)).toBeNull()
  })
})
