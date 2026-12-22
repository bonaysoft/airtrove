import { describe, expect, it, vi } from 'vitest'
import type { StorageConfig } from '../ports'
import { createS3StorageGateway, S3StorageError } from './s3'

const baseConfig: StorageConfig = {
  kind: 's3',
  endpoint: 'https://s3.example.test',
  bucket: 'media-bucket',
  region: 'us-east-1',
  prefix: 'media',
  credentials: {
    accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
    secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
  },
  options: { forcePathStyle: true },
}

describe('S3 SigV4 storage gateway', () => {
  it('probes bucket with SigV4 Authorization header and throws on failure', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(new Response(null, { status: 403 }))

    const gateway = createS3StorageGateway(fetchMock, () => new Date('2026-11-30T00:00:00.000Z'))
    await expect(gateway.probe(baseConfig)).resolves.toBeUndefined()

    const [url, init] = fetchMock.mock.calls[0] ?? []
    expect(url).toBe('https://s3.example.test/media-bucket')
    expect(init?.method).toBe('HEAD')
    const headers = init?.headers as Headers
    expect(headers.get('Authorization')).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE\/20261130\/us-east-1\/s3\/aws4_request/,
    )
    expect(headers.get('x-amz-date')).toBe('20261130T000000Z')

    await expect(gateway.probe(baseConfig)).rejects.toBeInstanceOf(S3StorageError)
  })

  it('creates, presigns, completes, and aborts multipart uploads', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response('<InitiateMultipartUploadResult><UploadId>upload-123</UploadId></InitiateMultipartUploadResult>', {
          status: 200,
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          '<CompleteMultipartUploadResult><ETag>&quot;final-etag-2&quot;</ETag></CompleteMultipartUploadResult>',
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(new Response(null, { status: 204 }))

    const gateway = createS3StorageGateway(fetchMock, () => new Date('2026-11-30T00:00:00.000Z'))

    const created = await gateway.createMultipartUpload(baseConfig, {
      objectKey: 'media/dl-1/movie.mkv',
      fileName: 'movie.mkv',
      totalBytes: 1024,
      partSizeBytes: 512,
      contentType: 'video/x-matroska',
    })
    expect(created.providerUploadId).toBe('upload-123')

    const grant = await gateway.presignUploadPart(baseConfig, {
      objectKey: 'media/dl-1/movie.mkv',
      providerUploadId: 'upload-123',
      partNumber: 1,
      partSizeBytes: 512,
      totalBytes: 1024,
      expiresInSeconds: 600,
    })
    expect(grant.method).toBe('PUT')
    expect(grant.partNumber).toBe(1)
    expect(grant.expiresAt).toBe(Date.parse('2026-11-30T00:10:00.000Z'))
    const parsedUrl = new URL(grant.url)
    expect(parsedUrl.pathname).toBe('/media-bucket/media/dl-1/movie.mkv')
    expect(parsedUrl.searchParams.get('partNumber')).toBe('1')
    expect(parsedUrl.searchParams.get('uploadId')).toBe('upload-123')
    expect(parsedUrl.searchParams.get('X-Amz-Algorithm')).toBe('AWS4-HMAC-SHA256')
    expect(parsedUrl.searchParams.get('X-Amz-Signature')).toMatch(/^[0-9a-f]{64}$/)

    const completed = await gateway.completeMultipartUpload(baseConfig, {
      objectKey: 'media/dl-1/movie.mkv',
      providerUploadId: 'upload-123',
      parts: [
        { partNumber: 2, etag: 'etag-2' },
        { partNumber: 1, etag: '"etag-1"' },
      ],
    })
    expect(completed.etag).toBe('"final-etag-2"')
    const completeBody = fetchMock.mock.calls[1]?.[1]?.body
    expect(completeBody).toBe(
      '<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>&quot;etag-1&quot;</ETag></Part><Part><PartNumber>2</PartNumber><ETag>&quot;etag-2&quot;</ETag></Part></CompleteMultipartUpload>',
    )

    await expect(
      gateway.abortMultipartUpload(baseConfig, {
        objectKey: 'media/dl-1/movie.mkv',
        providerUploadId: 'upload-123',
      }),
    ).resolves.toBeUndefined()
  })

  it('includes session token when provided and rejects missing S3 credentials', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      expect(new Headers(init?.headers).get('x-amz-security-token')).toBe('sess-tok-1')
      return new Response(null, { status: 200 })
    })
    const gateway = createS3StorageGateway(fetchMock as typeof fetch, () => new Date('2026-11-30T00:00:00.000Z'))
    const withSession = {
      ...baseConfig,
      credentials: { ...baseConfig.credentials, sessionToken: 'sess-tok-1' },
    }
    await gateway.probe(withSession)
    const grant = await gateway.presignUploadPart(withSession, {
      objectKey: 'media/dl-1/movie.mkv',
      providerUploadId: 'upload-123',
      partNumber: 1,
      partSizeBytes: 512,
      totalBytes: 1024,
      expiresInSeconds: 600,
    })
    expect(new URL(grant.url).searchParams.get('X-Amz-Security-Token')).toBe('sess-tok-1')

    await expect(gateway.probe({ ...baseConfig, credentials: {} })).rejects.toThrow('accessKeyId')
  })

  it('sorts presigned query parameters by ASCII code point order for AWS SigV4 compatibility', async () => {
    const gateway = createS3StorageGateway(vi.fn<typeof fetch>(), () => new Date('2026-11-30T00:00:00.000Z'))
    const grant = await gateway.presignUploadPart(baseConfig, {
      objectKey: 'media/dl-1/movie.mkv',
      providerUploadId: 'upload-123',
      partNumber: 1,
      partSizeBytes: 512,
      totalBytes: 1024,
      expiresInSeconds: 600,
    })

    const { createHash, createHmac } = await import('node:crypto')
    const canonicalQuery = [
      'X-Amz-Algorithm=AWS4-HMAC-SHA256',
      'X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20261130%2Fus-east-1%2Fs3%2Faws4_request',
      'X-Amz-Date=20261130T000000Z',
      'X-Amz-Expires=600',
      'X-Amz-SignedHeaders=host',
      'partNumber=1',
      'uploadId=upload-123',
    ].join('&')
    const canonicalRequest = [
      'PUT',
      '/media-bucket/media/dl-1/movie.mkv',
      canonicalQuery,
      'host:s3.example.test\n',
      'host',
      'UNSIGNED-PAYLOAD',
    ].join('\n')
    const stringToSign = [
      'AWS4-HMAC-SHA256',
      '20261130T000000Z',
      '20261130/us-east-1/s3/aws4_request',
      createHash('sha256').update(canonicalRequest).digest('hex'),
    ].join('\n')
    const kDate = createHmac('sha256', 'AWS4wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY').update('20261130').digest()
    const kRegion = createHmac('sha256', kDate).update('us-east-1').digest()
    const kService = createHmac('sha256', kRegion).update('s3').digest()
    const kSigning = createHmac('sha256', kService).update('aws4_request').digest()
    const expectedSignature = createHmac('sha256', kSigning).update(stringToSign).digest('hex')

    expect(new URL(grant.url).searchParams.get('X-Amz-Signature')).toBe(expectedSignature)
  })

  it('hands out a short-lived presigned GET link for an archived object', async () => {
    const gateway = createS3StorageGateway(vi.fn<typeof fetch>(), () => new Date('2026-11-30T00:00:00.000Z'))
    const link = new URL(
      (await gateway.createDownloadLink?.(baseConfig, {
        objectKey: 'media/dl-1/Sintel (2010).mp4',
        expiresInSeconds: 99_999,
      })) ?? '',
    )
    expect(decodeURIComponent(link.pathname)).toMatch(/\/media\/dl-1\/Sintel \(2010\)\.mp4$/)
    expect(link.searchParams.get('X-Amz-Expires')).toBe('3600')
    expect(link.searchParams.get('X-Amz-SignedHeaders')).toBe('host')
    expect(link.searchParams.get('X-Amz-Signature')).toMatch(/^[0-9a-f]{64}$/)
  })

  it('A13 deletes only the file whose size matches and signs the encoded key', async () => {
    const objectKey = 'library/Movies/Sintel (2010) [1080p] #1.mkv'
    const file = { objectKey, sizeBytes: 6 }
    const head = (status = 200, length?: string) =>
      new Response(null, { status, headers: length === undefined ? {} : { 'Content-Length': length } })
    const gatewayFor = (fetchMock: typeof fetch) =>
      createS3StorageGateway(fetchMock, () => new Date('2026-11-30T00:00:00.000Z'))
    const methods = (fetchMock: ReturnType<typeof vi.fn<typeof fetch>>) =>
      fetchMock.mock.calls.map(([, init]) => init?.method)

    const missing = vi.fn<typeof fetch>().mockResolvedValueOnce(head(404))
    await expect(gatewayFor(missing).removeFile?.(baseConfig, file)).resolves.toBeUndefined()
    expect(methods(missing)).toEqual(['HEAD'])

    const different = vi.fn<typeof fetch>().mockResolvedValueOnce(head(200, '7'))
    await expect(gatewayFor(different).removeFile?.(baseConfig, file)).resolves.toBeUndefined()
    expect(methods(different)).toEqual(['HEAD'])

    const unknownSize = vi.fn<typeof fetch>().mockResolvedValueOnce(head(200))
    await expect(gatewayFor(unknownSize).removeFile?.(baseConfig, file)).rejects.toBeInstanceOf(S3StorageError)
    expect(methods(unknownSize)).toEqual(['HEAD'])

    const matching = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(head(200, '6'))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
    await expect(gatewayFor(matching).removeFile?.(baseConfig, file)).resolves.toBeUndefined()
    expect(methods(matching)).toEqual(['HEAD', 'DELETE'])
    const [headUrl, headInit] = matching.mock.calls[0] ?? []
    const [deleteUrl, deleteInit] = matching.mock.calls[1] ?? []
    expect(headInit?.method).toBe('HEAD')
    expect(deleteInit?.method).toBe('DELETE')
    expect(new URL(String(headUrl)).pathname).toBe(new URL(String(deleteUrl)).pathname)
    const target = new URL(String(deleteUrl))
    expect(target.pathname).toBe('/media-bucket/library/Movies/Sintel%20%282010%29%20%5B1080p%5D%20%231.mkv')
    expect(target.search).toBe('')
    expect(new Headers(deleteInit?.headers).get('Authorization')).toMatch(/^AWS4-HMAC-SHA256 /)

    const refused = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(head(200, '6'))
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
    await expect(gatewayFor(refused).removeFile?.(baseConfig, file)).rejects.toBeInstanceOf(S3StorageError)
    expect(methods(refused)).toEqual(['HEAD', 'DELETE'])

    const byId = vi.fn<typeof fetch>()
    await expect(gatewayFor(byId).removeFile?.(baseConfig, { objectKey, fileId: 'remote-1' })).rejects.toBeInstanceOf(
      S3StorageError,
    )
    expect(byId).not.toHaveBeenCalled()
  })
})
