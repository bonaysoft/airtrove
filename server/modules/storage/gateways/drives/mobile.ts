import { SaxesParser } from 'saxes'
import { z } from 'zod'
import type { DigestRequest, StorageConfig, StorageGateway } from '../../ports'
import { type DriveContext, DriveError, type DriveFiles } from './client'
import {
  bytes,
  checkParts,
  decoded,
  md5,
  nonempty,
  parseJson,
  read,
  requestText,
  scopedParts,
  trustedUrl,
} from './guangya-mobile-pan123-tianyi'
import { mobileAuth, mobileHeaders } from './mobile-auth'
import { mobileWebDrive, mobileWebUpload } from './mobile-web'
import { abortUpload, beginUpload, finishUpload, signPart, signParts } from './multipart'
import { listShareFiles, transferShare } from './share'
import {
  download,
  driveContext,
  type Files,
  listFiles,
  listFolders,
  locateUpload,
  probe,
  readQuota,
  removeFile,
} from './tree'
import type { UploadFactory } from './upload'

const origin = 'https://miniapp.yun.139.com/richlifeApp/devapp/'
const domains = ['yun.139.com', 'mcloud.139.com', 'cmecloud.cn']
const accountFolder = z.object({ code: z.literal(0), data: z.object({ exist: z.literal(true), appFileId: nonempty }) })
const upload = z.object({
  task: nonempty,
  url: nonempty,
  id: nonempty,
  name: nonempty,
  total: bytes.positive(),
  size: bytes.positive(),
})
const xmlText = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
class Element {
  children: Element[] = []
  text = ''
  constructor(readonly name: string) {}
  one(name: string) {
    const matches = this.children.filter((child) => child.name === name)
    if (matches.length !== 1) throw new DriveError('invalid')
    return matches[0]
  }
  field(name: string) {
    return read(nonempty, this.one(name).text)
  }
  list(name: string, item: string) {
    return this.children.filter((c) => c.name === name).flatMap((c) => c.children.filter((x) => x.name === item))
  }
}
function parse(text: string) {
  const parser = new SaxesParser()
  const stack = [new Element('document')]
  const invalid = (): never => {
    throw new DriveError('invalid')
  }
  parser.on('doctype', invalid)
  parser.on('error', invalid)
  parser.on('opentag', (tag) => {
    if (stack.length > 20) invalid()
    if (stack.length === 1 && tag.attributes.resultCode !== '0') throw new DriveError('rejected')
    const element = new Element(tag.name)
    stack.at(-1)!.children.push(element)
    stack.push(element)
  })
  const append = (text: string) => {
    stack.at(-1)!.text += text
  }
  parser.on('text', append)
  parser.on('cdata', append)
  parser.on('closetag', () => stack.pop())
  parser.write(text).close()
  return stack[0].one('result')
}
function mobile(context: DriveContext) {
  const headers = mobileHeaders(context.credential)
  const send = (path: string, body: string, type = 'text/xml') =>
    requestText(context.fetch, origin + path, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': `${type}; charset=utf-8` },
      body,
    })
  let root: Promise<string> | undefined
  return {
    async parent(id: string) {
      if (id !== '/') return xmlText(id)
      root ??= send('getAppFileId', '{"type":"1"}', 'application/json').then((text) =>
        xmlText(read(accountFolder, parseJson(text)).data.appFileId),
      )
      return root
    },
    async call(path: string, body: string) {
      return parse(await send(path, `<${path}>${body}</${path}>`))
    },
    link(raw: string) {
      const url = trustedUrl(raw, domains)
      if ([headers.secretkey, headers.accesstoken].some((key) => decoded(url).includes(key)))
        throw new DriveError('invalid')
      return url
    },
  }
}
export function mobileDrive(context: DriveContext): DriveFiles {
  const api = mobile(context)
  return {
    rootId: '/',
    async list(parentId, cursor) {
      const start = read(bytes.positive(), Number(cursor ?? 1))
      const page = (
        await api.call(
          'getdisk',
          `<catalogID>${await api.parent(parentId)}</catalogID><filterType>0</filterType><startNumber>${start}</startNumber><endNumber>${start + 199}</endNumber><catalogType>-1</catalogType>`,
        )
      ).one('getDiskResult')
      const total = read(bytes, Number(page.field('nodeCount')))
      const folders = page
        .list('catalogList', 'catalogInfo')
        .map((row) => ({ id: row.field('catalogID'), name: row.field('catalogName'), folder: true, sizeBytes: 0 }))
      const files = page.list('contentList', 'contentInfo').map((row) => {
        const digest = row.children.find((x) => x.name === 'digest')?.text
        return {
          id: row.field('contentID'),
          name: row.field('contentName'),
          folder: false,
          sizeBytes: read(bytes, Number(row.field('contentSize'))),
          ...(digest && { digest: { algorithm: 'md5' as const, value: read(md5, digest.toLowerCase()) } }),
        }
      })
      const items = [...folders, ...files]
      const next = start + items.length
      if (next - 1 > total || (!items.length && next <= total)) throw new DriveError('invalid')
      return { items, next: next <= total ? String(next) : null }
    },
    async createFolder(parentId, name) {
      const result = await api.call(
        'createCatalogExt',
        `<createCatalogExtReq><parentCatalogID>${await api.parent(parentId)}</parentCatalogID><newCatalogName>${xmlText(name)}</newCatalogName></createCatalogExtReq>`,
      )
      return result.one('catalogInfo').field('catalogID')
    },
    async download(file) {
      const result = await api.call('downloadRequest', `<contentID>${xmlText(file.id)}</contentID>`)
      return { url: api.link(result.field('String')), headers: {}, getOnly: true }
    },
  }
}
export const mobileUpload: UploadFactory = (context) => {
  const api = mobile(context)
  return {
    async start({ parentId, name, totalBytes, partSizeBytes, hashes }) {
      const digest = read(md5, hashes.md5)
      const result = (
        await api.call(
          'pcUploadFileRequest',
          `<totalSize>${totalBytes}</totalSize><parentCatalogID>${await api.parent(parentId)}</parentCatalogID><operation>3</operation><uploadContentList length="1"><uploadContentInfo><contentName>${xmlText(name)}</contentName><contentSize>${totalBytes}</contentSize><digest>${digest.toUpperCase()}</digest></uploadContentInfo></uploadContentList>`,
        )
      ).one('uploadResult')
      const file = result.one('newContentIDList').one('newContent')
      const id = file.field('contentID')
      if (file.field('contentName') !== name) throw new DriveError('conflict')
      const need = read(z.enum(['0', '1', '2']), file.field('isNeedUpload'))
      if (need !== '1') return { instant: true, state: null, fileId: id, resultEtag: digest }
      return {
        state: {
          id,
          task: result.field('uploadTaskID'),
          url: api.link(result.field('redirectionUrl')),
          total: totalBytes,
          size: partSizeBytes,
          name,
        },
        partSizeBytes,
      }
    },
    async grants(state, numbers) {
      const { task, url, total, size, name } = read(upload, state)
      checkParts(Math.ceil(total / size), numbers)
      const { secretkey, accesstoken } = mobileHeaders(context.credential)
      return scopedParts(
        numbers.map((partNumber) => {
          const start = (partNumber - 1) * size,
            end = Math.min(total, start + size),
            last = end === total
          return {
            method: 'POST' as const,
            responseCheck: 'xml-result-code' as const,
            partNumber,
            url: api.link(url),
            expiresAt: Date.now() + 600000,
            headers: {
              Range: `bytes=${start}-${end - 1}`,
              rangeType: last ? '2' : '1',
              contentSize: String(last ? total : size),
              uploadtaskID: task,
              'Content-Type': `application/octet-stream; name=${encodeURIComponent(name)}`,
              'x-NameCoding': 'urlencoding',
            },
          }
        }),
        accesstoken,
        secretkey,
      )
    },
    async complete(state) {
      return { fileId: read(upload, state).id }
    },
  }
}
const isWebMobile = (context: Pick<DriveContext, 'authMode' | 'credential'>) =>
  context.authMode === 'web' || !context.credential.trim().startsWith('{')
const isWebMobileCredentials = (credentials: StorageConfig['credentials']) => {
  if (credentials.cookieCloud) return true
  if (credentials.refreshToken || credentials.clientId) return false
  return isWebMobile({ authMode: credentials.authMode, credential: credentials.driveSession ?? '' })
}
const mobileUnifiedFiles: Files = (context) => (isWebMobile(context) ? mobileWebDrive(context) : mobileDrive(context))
const mobileUnifiedUpload: UploadFactory = (context) =>
  isWebMobile(context) ? mobileWebUpload(context) : mobileUpload(context)
const mobileShareClient = (context: DriveContext) =>
  mobileWebDrive({ ...context, credential: context.shareCredential ?? context.credential })

const mobileDigests: DigestRequest = { algorithms: ['md5', 'sha256'] }
const mobileParts = signParts(mobileUnifiedUpload)
export const mobileStorageGateway: StorageGateway = {
  deviceAuth: mobileAuth,
  uploadMode: 'sequential',
  digests: mobileDigests,
  lookedUpHashes: (config) => (isWebMobile(driveContext(config, fetch)) ? ['sha256'] : null),
  signInTakesLookedUpHashes: (credentials) => isWebMobileCredentials(credentials),
  removeFile: removeFile(mobileUnifiedFiles),
  listShareFiles: listShareFiles(mobileShareClient),
  shareDigests: ['md5'],
  transferShare: transferShare(mobileShareClient),
  probe: probe(mobileUnifiedFiles),
  readQuota: readQuota(mobileUnifiedFiles),
  listFolders: listFolders(mobileUnifiedFiles),
  listFiles: listFiles(mobileUnifiedFiles),
  locateUpload: locateUpload(mobileUnifiedFiles),
  createDownloadRequest: download(mobileUnifiedFiles),
  createMultipartUpload: beginUpload(mobileUnifiedFiles, mobileUnifiedUpload, mobileDigests),
  presignUploadPart: signPart(mobileParts),
  presignUploadParts: mobileParts,
  completeMultipartUpload: finishUpload(mobileUnifiedFiles, mobileUnifiedUpload),
  abortMultipartUpload: abortUpload(mobileUnifiedUpload),
}
