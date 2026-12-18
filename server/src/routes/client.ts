import path from 'node:path'
import type { FastifyInstance } from 'fastify'
import { config, MUSIC_DIR } from '../core/config.js'
import { requireApiKey } from './auth.js'
import { enqueueDownload, enqueueDownloadBatch } from './download.js'
import { listClientSources } from './sources.js'
import { clientLyrics } from '../core/search/client-lyrics.js'

export async function clientRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('onRequest', async (req, reply) => {
    if (!requireApiKey(req, reply)) return reply
  })

  app.get('/api/v1/client/connection', async () => ({ ok: true, service: 'music-hub', apiVersion: 1 }))

  app.get('/api/v1/client/download-options', async () => {
    const { download, scrape } = config
    const targets = (scrape.targetDirs ?? []).map(({ id, name, dir }) => ({ id, name, path: path.relative(MUSIC_DIR, dir) }))
    const defaultTarget = targets.find(({ id }) => id === scrape.defaultTargetId)
      ?? (scrape.targetDir ? { id: null, name: '默认目录', path: path.relative(MUSIC_DIR, scrape.targetDir) } : null)
    return {
      download: { configured: !!download.dir, path: download.dir ? path.relative(MUSIC_DIR, download.dir) : null, defaultQuality: download.defaultQuality },
      scrape: {
        enabled: scrape.enabled, autoOnDownload: scrape.autoOnDownload, defaultTarget, targets,
        libraryMappings: (scrape.libraryMappings ?? (scrape.libraryRemoteDir && scrape.libraryLocalDir
          ? [{ remoteDir: scrape.libraryRemoteDir, localDir: scrape.libraryLocalDir }] : []))
          .map(({ remoteDir, localDir }) => ({ remoteDir, localDir: path.relative(MUSIC_DIR, localDir) })),
      },
    }
  })

  app.get('/api/v1/client/sources', async () => ({ sources: listClientSources() }))
  app.post<{ Body: unknown }>('/api/v1/client/lyrics', { bodyLimit: 8192 }, async (req, reply) => {
    reply.header('Cache-Control', 'no-store')
    return { lyric: await clientLyrics(req.body) }
  })
  app.post<{ Body: Parameters<typeof enqueueDownload>[0] }>('/api/v1/client/download', async (req, reply) => enqueueDownload(req.body, reply))
  app.post<{ Body: Parameters<typeof enqueueDownloadBatch>[0] }>('/api/v1/client/download/batch', async (req, reply) => enqueueDownloadBatch(req.body, reply))
}
