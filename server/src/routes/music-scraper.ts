import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { MUSIC_DIR } from '../core/config.js'
import { library } from '../core/library/cache.js'
import { musicScrapeJobStore } from '../core/db/music-scrape-jobs.js'
import { navidromeClient } from '../core/navidrome/client.js'
import { createTrackCandidateLookup } from '../core/search/candidates.js'
import { getLocalTrackMappings, localTrackService } from '../core/scrape/local-track-service.js'
import { createMusicScraperService, MusicScraperError } from '../core/scrape/music-scraper.js'
import { MAX_COVER_BASE64_LENGTH } from '../core/scrape/local-track.js'
import { canViewApiRecords, isKeyCall } from './auth.js'
import { prepareTrackArtwork } from './track-artwork.js'

type MusicScraperService = ReturnType<typeof createMusicScraperService>

export interface MusicScraperRouteOptions {
  service?: MusicScraperService
}

function sendError(reply: FastifyReply, error: unknown) {
  if (error instanceof MusicScraperError) {
    return reply.code(error.statusCode).send({ error: error.message, code: error.code })
  }
  return reply.code(500).send({ error: error instanceof Error ? error.message : '音乐刮削失败' })
}

export async function musicScraperRoutes(app: FastifyInstance, options: MusicScraperRouteOptions = {}): Promise<void> {
  let scanTimer: ReturnType<typeof setTimeout> | undefined
  const scheduleScan = (): void => {
    if (scanTimer) clearTimeout(scanTimer)
    scanTimer = setTimeout(() => {
      scanTimer = undefined
      if (!navidromeClient.configured) return
      if (library.getStatus().loading) { scheduleScan(); return }
      library.refresh(true)
    }, 600)
    scanTimer.unref?.()
  }
  app.addHook('onClose', async () => { if (scanTimer) clearTimeout(scanTimer) })

  const service = options.service ?? createMusicScraperService({
    getMappings: getLocalTrackMappings,
    localTracks: localTrackService,
    createCandidateLookup: () => createTrackCandidateLookup(),
    prepareCover: prepareTrackArtwork,
    musicRoot: MUSIC_DIR,
    onUpdated: () => scheduleScan(),
    jobStore: options.service ? undefined : musicScrapeJobStore,
  })
  if (!options.service) musicScrapeJobStore.markInterrupted()

  const allowBrowser = (req: FastifyRequest, reply: FastifyReply): boolean => {
    reply.header('Cache-Control', 'no-store')
    if (!canViewApiRecords(req) || isKeyCall(req)) {
      reply.code(403).send({ error: '请在网页登录后使用音乐刮削' })
      return false
    }
    return true
  }

  // Read-only task history is also useful in the mobile client, which
  // authenticates with an APPKEY instead of a browser session.
  const allowTaskHistory = (req: FastifyRequest, reply: FastifyReply): boolean => {
    reply.header('Cache-Control', 'no-store')
    if (isKeyCall(req) || canViewApiRecords(req)) return true
    reply.code(403).send({ error: '请先登录或提供有效 APPKEY 查看刮削任务' })
    return false
  }

  app.get<{ Querystring: { root?: string; path?: string } }>('/api/v1/music-scraper/browse', async (req, reply) => {
    if (!allowBrowser(req, reply)) return
    try {
      return await service.browse(req.query ?? {})
    } catch (error) {
      return sendError(reply, error)
    }
  })

  app.post<{ Body: unknown }>('/api/v1/music-scraper/jobs', { bodyLimit: 512 * 1024 }, async (req, reply) => {
    if (!allowBrowser(req, reply)) return
    try {
      return reply.code(201).send(service.createJob(req.body))
    } catch (error) {
      return sendError(reply, error)
    }
  })

  app.post<{ Body: { root?: unknown; path?: unknown } }>('/api/v1/music-scraper/file-info', { bodyLimit: 4096 }, async (req, reply) => {
    if (!allowBrowser(req, reply)) return
    try {
      return await service.fileInfo(req.body ?? {})
    } catch (error) {
      return sendError(reply, error)
    }
  })

  app.patch<{ Body: unknown }>(
    '/api/v1/music-scraper/file-info',
    { bodyLimit: 128 * 1024 + MAX_COVER_BASE64_LENGTH },
    async (req, reply) => {
      if (!allowBrowser(req, reply)) return
      try {
        return await service.updateFile(req.body ?? {})
      } catch (error) {
        return sendError(reply, error)
      }
    },
  )

  app.get<{ Querystring: { root?: string; path?: string } }>('/api/v1/music-scraper/cover', async (req, reply) => {
    if (!allowBrowser(req, reply)) return
    try {
      const cover = await service.fileCover(req.query ?? {})
      return reply.type(cover.mimeType).header('X-Content-Type-Options', 'nosniff').send(cover.bytes)
    } catch (error) {
      return sendError(reply, error)
    }
  })

  app.get('/api/v1/music-scraper/jobs', async (req, reply) => {
    if (!allowTaskHistory(req, reply)) return
    try {
      return { jobs: service.listJobs(100) }
    } catch (error) {
      return sendError(reply, error)
    }
  })

  app.get<{ Params: { id: string } }>('/api/v1/music-scraper/jobs/:id', async (req, reply) => {
    if (!allowTaskHistory(req, reply)) return
    try {
      const job = service.getJob(req.params.id)
      if (!job) return reply.code(404).send({ error: '刮削任务不存在或已过期' })
      return job
    } catch (error) {
      return sendError(reply, error)
    }
  })
}

export default musicScraperRoutes
