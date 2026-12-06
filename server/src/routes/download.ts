/**
 * 下载 + 任务路由
 *   POST   /api/v1/download        提交下载任务
 *   GET    /api/v1/tasks           任务列表（可 ?status=）
 *   GET    /api/v1/tasks/:id       单任务详情
 *   POST   /api/v1/tasks/:id/retry 重试
 *   POST   /api/v1/tasks/:id/cancel 取消
 *   DELETE /api/v1/tasks/:id       删除记录
 */
import type { FastifyInstance, FastifyReply } from 'fastify'
import { config } from '../core/config.js'
import { DownloadDirectoryError } from '../core/download/index.js'
import { downloadQueue } from '../core/download/queue.js'
import { isPlatform, ALL_PLATFORMS } from '../core/search/index.js'
import { OrganizeDirectoryError } from '../core/scrape/organize.js'
import { ScrapeTargetIdError, snapshotScrapeTarget, type FrozenScrapeTarget } from '../core/scrape/targets.js'
import type { MusicInfo } from '../core/adapters/common.js'
import type { Quality } from '../core/source-engine/lx-env.js'
import type { TaskStatus } from '../core/db/index.js'

const VALID_QUALITIES: Quality[] = ['flac24bit', 'flac', '320k', '128k']

interface DownloadBody {
  platform?: string
  musicInfo?: MusicInfo
  quality?: Quality
  primarySourceId?: string
  sourceIds?: string[]
  scrapeTargetId?: string
}

interface BatchDownloadBody {
  quality?: Quality
  primarySourceId?: string
  sourceIds?: string[]
  scrapeTargetId?: string
  items?: { platform?: string; musicInfo?: MusicInfo; quality?: Quality }[]
}

export async function allowDownload(reply: FastifyReply): Promise<boolean> {
  try {
    await downloadQueue.ensureReady()
    return true
  } catch (err) {
    if (!(err instanceof DownloadDirectoryError)) throw err
    reply.code(409).send({ error: err.message })
    return false
  }
}

export async function resolveDownloadTarget(reply: FastifyReply, selection: unknown): Promise<FrozenScrapeTarget | null | undefined> {
  try {
    return await snapshotScrapeTarget(selection)
  } catch (err) {
    if (!(err instanceof ScrapeTargetIdError) && !(err instanceof OrganizeDirectoryError)) throw err
    reply.code(err.statusCode).send({ error: err.message })
  }
}

export async function enqueueDownload(body: DownloadBody | undefined, reply: FastifyReply) {
  const { platform, musicInfo, quality = config.download.defaultQuality, primarySourceId, sourceIds, scrapeTargetId } = body ?? {}
  if (!platform || !isPlatform(platform)) return reply.code(400).send({ error: 'invalid platform', valid: ALL_PLATFORMS })
  if (!musicInfo || !['string', 'number'].includes(typeof musicInfo.songmid) || !String(musicInfo.songmid).trim()
    || typeof musicInfo.name !== 'string' || !musicInfo.name.trim() || typeof musicInfo.singer !== 'string') {
    return reply.code(400).send({ error: 'musicInfo (with songmid, name & singer) is required' })
  }
  if (!VALID_QUALITIES.includes(quality)) return reply.code(400).send({ error: 'invalid quality', valid: VALID_QUALITIES })
  if ((primarySourceId !== undefined && typeof primarySourceId !== 'string')
    || (sourceIds !== undefined && (!Array.isArray(sourceIds) || sourceIds.some(id => typeof id !== 'string')))) {
    return reply.code(400).send({ error: 'invalid source IDs' })
  }
  const scrapeTargetSnapshot = await resolveDownloadTarget(reply, scrapeTargetId)
  if (scrapeTargetSnapshot === undefined || !await allowDownload(reply)) return reply
  const id = downloadQueue.enqueue({ platform, musicInfo, quality, primarySourceId, sourceIds, scrapeTargetSnapshot })
  return reply.code(201).send({ id, status: 'pending' })
}

export async function enqueueDownloadBatch(body: BatchDownloadBody | undefined, reply: FastifyReply, fallbackQuality = config.download.defaultQuality) {
  const { items, quality: defaultQuality = fallbackQuality, primarySourceId, sourceIds, scrapeTargetId } = body ?? {}
  if ((primarySourceId !== undefined && typeof primarySourceId !== 'string')
    || (sourceIds !== undefined && (!Array.isArray(sourceIds) || sourceIds.some(id => typeof id !== 'string')))) {
    return reply.code(400).send({ error: 'invalid source IDs' })
  }
  if (!Array.isArray(items) || items.length === 0) return reply.code(400).send({ error: 'items (non-empty array) is required' })
  if (items.length > 200) return reply.code(400).send({ error: 'too many items (max 200)' })
  const scrapeTargetSnapshot = await resolveDownloadTarget(reply, scrapeTargetId)
  if (scrapeTargetSnapshot === undefined || !await allowDownload(reply)) return reply

  const accepted: { index: number; id: string; name?: string }[] = []
  const rejected: { index: number; error: string }[] = []
  items.forEach((item, index) => {
    const platform = item?.platform
    const musicInfo = item?.musicInfo
    const quality = item?.quality ?? defaultQuality
    if (!platform || !isPlatform(platform)) return void rejected.push({ index, error: 'invalid platform' })
    if (!musicInfo || !['string', 'number'].includes(typeof musicInfo.songmid) || !String(musicInfo.songmid).trim()
      || typeof musicInfo.name !== 'string' || !musicInfo.name.trim() || typeof musicInfo.singer !== 'string') {
      return void rejected.push({ index, error: 'musicInfo (with songmid, name & singer) is required' })
    }
    if (!VALID_QUALITIES.includes(quality)) return void rejected.push({ index, error: 'invalid quality' })
    const id = downloadQueue.enqueue({ platform, musicInfo, quality, primarySourceId, sourceIds, scrapeTargetSnapshot })
    accepted.push({ index, id, name: musicInfo.name })
  })
  return reply.code(201).send({ acceptedCount: accepted.length, rejectedCount: rejected.length, accepted, rejected })
}

export async function downloadRoutes(app: FastifyInstance): Promise<void> {
  app.post<{ Body: DownloadBody }>('/api/v1/download', async (req, reply) => enqueueDownload(req.body, reply))
  app.post<{ Body: BatchDownloadBody }>('/api/v1/download/batch', async (req, reply) => enqueueDownloadBatch(req.body, reply, 'flac'))

  app.get<{ Querystring: { status?: string } }>('/api/v1/tasks', async (req) => {
    const status = req.query.status as TaskStatus | undefined
    return { tasks: downloadQueue.list(status) }
  })

  app.get<{ Params: { id: string } }>('/api/v1/tasks/:id', async (req, reply) => {
    const t = downloadQueue.get(req.params.id)
    if (!t) return reply.code(404).send({ error: 'task not found' })
    return t
  })

  app.post<{ Params: { id: string } }>('/api/v1/tasks/:id/retry', async (req, reply) => {
    if (!await allowDownload(reply)) return reply
    const ok = downloadQueue.retry(req.params.id)
    if (!ok) return reply.code(409).send({ error: 'task not retryable' })
    return { id: req.params.id, status: 'pending' }
  })

  app.post<{ Params: { id: string } }>('/api/v1/tasks/:id/cancel', async (req, reply) => {
    const ok = downloadQueue.cancel(req.params.id)
    if (!ok) return reply.code(409).send({ error: 'task not cancelable' })
    return { id: req.params.id, status: 'canceled' }
  })

  app.delete<{ Params: { id: string } }>('/api/v1/tasks/:id', async (req, reply) => {
    const ok = downloadQueue.remove(req.params.id)
    if (!ok) return reply.code(404).send({ error: 'task not found' })
    return { id: req.params.id, deleted: true }
  })
}
