import { describe, expect, it } from 'vitest'
import { latinNames, otherNameQueries, writtenVariants } from './release-names'

const SUN = [
  { value: '孫燕姿', locale: null, primary: true },
  { value: '孙燕姿', locale: null, primary: true },
  { value: 'Stef Sun', locale: null, primary: null },
  { value: 'Stefanie Sun', locale: 'en', primary: true },
  { value: '¥¼§¹¦¨', locale: null, primary: null },
  { value: 'ËïÑà×Ë', locale: null, primary: null },
  { value: 'スン・イェンツー', locale: 'ja', primary: false },
]

describe('the other names a request is searched by [spec: requests/other-names]', () => {
  it('asks for a Chinese album by its artist and title in Latin script and in the other Chinese script', () => {
    expect(
      otherNameQueries({
        title: '我要的幸福',
        creator: '孫燕姿',
        titleNames: [
          { value: '我要的幸福', locale: null, primary: true },
          { value: 'My Desired Happiness', locale: 'en', primary: true },
        ],
        creatorNames: SUN,
        order: 'creator-title',
      }),
    ).toEqual(['Stefanie Sun My Desired Happiness', 'Stefanie Sun 我要的幸福', '孙燕姿 我要的幸福'])
  })

  it('pairs the Latin name of the artist with the title when the title has none', () => {
    expect(
      otherNameQueries({
        title: '依然范特西',
        creator: '周杰倫',
        titleNames: [{ value: '依然范特西', locale: null, primary: true }],
        creatorNames: [
          { value: 'Chieh-Lun Chou', locale: 'en', primary: false },
          { value: 'Jay', locale: 'en', primary: false },
          { value: 'Jay Chou', locale: 'en', primary: true },
          { value: 'Zhou Jielun', locale: 'zh_Latn', primary: false },
          { value: '周杰伦', locale: 'zh_Hans', primary: true },
        ],
        order: 'creator-title',
      }),
    ).toEqual(['Jay Chou 依然范特西', '周杰伦 依然范特西', '周傑倫 依然範特西'])
  })

  it('asks for a Latin title by the Latin name of its Chinese artist', () => {
    expect(
      otherNameQueries({
        title: 'Eyes on Me',
        creator: '王菲',
        titleNames: [],
        creatorNames: [{ value: 'Faye Wong', locale: 'en', primary: true }],
        order: 'creator-title',
      }),
    ).toEqual(['Faye Wong Eyes on Me'])
  })

  it('keeps a book in title-then-author order', () => {
    expect(
      otherNameQueries({
        title: '活着',
        creator: '余华',
        titleNames: [{ value: 'To Live' }],
        creatorNames: [{ value: 'Yu, Hua' }, { value: 'Yu Hua', locale: 'en', primary: true }],
        order: 'title-creator',
      }),
    ).toEqual(['To Live Yu Hua', '活着 Yu Hua', '活着 餘華'])
  })

  it('adds nothing for a work whose own query is already in Latin script', () => {
    expect(
      otherNameQueries({
        title: 'OK Computer',
        creator: 'Radiohead',
        titleNames: [{ value: 'OK 電腦' }],
        creatorNames: [{ value: '电台司令' }],
        order: 'creator-title',
      }),
    ).toEqual([])
  })

  it('reads only names in Latin script, the primary English one first, and skips mis-decoded ones', () => {
    expect(latinNames(SUN)).toEqual(['Stefanie Sun', 'Stef Sun'])
  })

  it('writes each name in both Chinese scripts after the names as given', () => {
    expect(writtenVariants(['依然范特西', '周杰倫', 'Jay Chou', '進階', null])).toEqual([
      '依然范特西',
      '周杰倫',
      'Jay Chou',
      '進階',
      '依然範特西',
      '周杰伦',
      '周傑倫',
      '进阶',
    ])
  })
})
