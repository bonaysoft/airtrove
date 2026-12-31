import { Hono } from 'hono'
import { registerDownloadStreamRoutes, registerStreamPieceRoutes } from './download-streams'
import { registerDownloadUploadRoutes, registerUploadTestPart } from './download-uploads'
import { registerDownloaderRoutes, registerPublicDownloaderSessionRoutes } from './downloaders'
import { registerDownloadRoutes } from './downloads'
import type { AcquisitionEnv } from './env'
import { registerIndexerRoutes } from './indexers'
import { registerIngestAttemptRoutes } from './ingest-attempts'
import { registerIngestDestinationRoutes } from './ingest-destinations'
import { registerPublicLocalDownloadRoutes } from './local-downloads'
import { registerTorrentRoutes } from './torrents'
import { registerUploadTests } from './upload-tests'

function routesOf(register: (routes: Hono<AcquisitionEnv>) => void): Hono<AcquisitionEnv> {
  const routes = new Hono<AcquisitionEnv>()
  register(routes)
  return routes
}

export const publicLocalDownloadRoutes = routesOf(registerPublicLocalDownloadRoutes)
export const publicDownloaderSessionRoutes = routesOf(registerPublicDownloaderSessionRoutes)
export const downloadUploadRoutes = routesOf((routes) => {
  registerDownloadUploadRoutes(routes)
  registerUploadTestPart(routes)
})
export const streamPieceRoutes = routesOf(registerStreamPieceRoutes)
export const indexerRoutes = routesOf(registerIndexerRoutes)
export const torrentRoutes = routesOf((routes) => {
  registerTorrentRoutes(routes)
  registerIngestDestinationRoutes(routes)
  registerIngestAttemptRoutes(routes)
})
export const downloaderRoutes = routesOf((routes) => {
  registerDownloaderRoutes(routes)
  registerUploadTests(routes)
})
export const downloadRoutes = routesOf(registerDownloadRoutes)
export const downloadStreamRoutes = routesOf(registerDownloadStreamRoutes)
