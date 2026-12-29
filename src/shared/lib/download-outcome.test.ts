import type { DownloadFailureCode } from '@shared/downloads'
import { describe, expect, it } from 'vitest'
import i18n from '@/app/i18n'
import { failureReason } from './download-outcome'

const t = i18n.getFixedT('zh-CN')
const reason = (message: string, failureCode: DownloadFailureCode | null = null) =>
  failureReason({ failureCode, leftOutFiles: [] }, message, t)

describe('why a download failed [spec: downloads/tasks/progress/failure-reason-shown]', () => {
  it.each([
    [
      'upload: submit manifest failed: {"detail":"There is already a different file at this location."}',
      '同一位置已有',
    ],
    ['The drive refused the operation. (HTTP 400: 32003: capacity limit)', '空间不足'],
    ['upload: a.mkv: storage rejected part 3 with HTTP 400: quotaExceeded: The drive is full.', '空间不足'],
    ['The drive needs to be authorized again.', '重新授权'],
    ['{"detail":"The drive refused the operation."}', '网盘拒绝'],
    ['{"type":"/problems/node-outdated"}', '版本过旧'],
    ['get part grant 1: Cannot issue part grants for a canceled upload session.', '上传已被取消'],
    ['upload: a.mkv: upload part 1/9: storage rejected part 1 with HTTP 409', 'HTTP 409'],
    ['upload: open upload challenge: net/http: TLS handshake timeout', '连接 Airtrove 超时'],
    ['No files in this download match the requested work (/problems/no-matching-files).', '没有符合要求'],
    ['download: http source returned 410 Gone: The link has expired', '下载链接已失效（HTTP 410）'],
    ['download: http source returned 502 Bad Gateway: The tunnel cannot reach', '返回了错误（HTTP 502）'],
    ['download: torrent a779 is already held by another task on this node', '另一个任务占用'],
    ['download: open /data/x: file name too long', '文件名过长'],
    ['download: torrent stalled: no metadata within 1h0m0s', '元数据'],
    ['download: torrent stalled: no new bytes for 6h0m0s', '下载停滞'],
    ['not_claimed', '没有认领'],
    ['Paused longer than the pause limit.', '暂停时间过长'],
  ])('names the cause of %j', (message, expected) => {
    expect(reason(message, 'internal')).toContain(expected)
  })

  it('falls to the reason the node named, and then to the message itself', () => {
    expect(reason('upload: strange', 'storage-rejected')).toBe('存储拒绝了上传的文件。')
    expect(reason('download: strange')).toBe('download: strange')
    expect(reason('upload: failed with HTTP 500: {"detail":"Something new"}')).toBe('Something new')
    expect(reason('upload: a.mkv: upload part 2/4: net/http: TLS handshake timeout', 'storage-rejected')).toBe(
      '存储拒绝了上传的文件。',
    )
    expect(reason('Canceled by user.')).toBeNull()
  })
})
