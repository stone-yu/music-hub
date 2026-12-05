/**
 * 刮削路由
 *   GET  /api/v1/scrape/tasks?status=             刮削任务列表
 *   GET  /api/v1/scrape/tasks/:id                 单任务详情
 *   POST /api/v1/scrape/tasks/:downloadTaskId     手动对某下载任务触发刮削
 *   POST /api/v1/scrape/scan                      手动触发 Navidrome 扫描
 *   POST /api/v1/scrape/organize                  仅整理不扫描（调试）
 */
import type { FastifyInstance } from 'fastify'
import { scrapeOrchestrator } from '../core/scrape/orchestrator.js'
import { organizeFile, OrganizeDirectoryError, requireOrganizeTarget } from '../core/scrape/organize.js'
import { navidromeClient } from '../core/navidrome/client.js'
import { library } from '../core/library/cache.js'
import { DataPathError } from '../core/config.js'
import { logger } from '../core/logger.js'
import type { ScrapeStatus } from '../core/db/scrape.js'

interface TasksQuery {
  status?: string
}

interface OrganizeBody {
  filePath?: string
  name?: string
  singer?: string
  album?: string
}

const VALID_STATUS: ScrapeStatus[] = ['pending', 'organizing', 'organized', 'scanning', 'done', 'failed', 'skipped']

export async function scrapeRoutes(app: FastifyInstance): Promise<void> {
  app.get<{ Querystring: TasksQuery }>('/api/v1/scrape/tasks', async (req) => {
    const { status } = req.query
    const filter = status && VALID_STATUS.includes(status as ScrapeStatus) ? (status as ScrapeStatus) : undefined
    return { tasks: scrapeOrchestrator.list(filter) }
  })

  app.get<{ Params: { id: string } }>('/api/v1/scrape/tasks/:id', async (req, reply) => {
    const task = scrapeOrchestrator.get(req.params.id)
    if (!task) return reply.code(404).send({ error: 'scrape task not found' })
    return task
  })

  app.post<{ Params: { downloadTaskId: string } }>('/api/v1/scrape/tasks/:downloadTaskId', async (req, reply) => {
    try {
      const id = await scrapeOrchestrator.enqueueByDownloadTask(req.params.downloadTaskId)
      if (!id) return reply.code(400).send({ error: '下载任务不存在、无文件或已刮削' })
      return { status: 'ok', scrapeTaskId: id }
    } catch (err) {
      if (err instanceof OrganizeDirectoryError) return reply.code(409).send({ error: err.message })
      if (err instanceof DataPathError) return reply.code(400).send({ error: err.message })
      throw err
    }
  })

  app.post('/api/v1/scrape/scan', async (_req, reply) => {
    const client = navidromeClient
    if (!client.configured) return reply.code(409).send({ error: '未配置 Navidrome，无法扫描' })
    if (!await client.startScan()) return reply.code(502).send({ error: 'Navidrome 未能启动扫描' })
    void client.waitForScan().then(() => library.refresh(false)).catch((err: Error) => {
      logger.warn({ error: err.message }, '[scrape] manual scan not confirmed')
    })
    return reply.code(202).send({ status: 'accepted' })
  })

  app.post<{ Body: OrganizeBody }>('/api/v1/scrape/organize', async (req, reply) => {
    const { filePath, name, singer, album } = req.body ?? {}
    if (typeof filePath !== 'string' || !filePath.trim() || typeof name !== 'string' || !name.trim()) {
      return reply.code(400).send({ error: 'filePath 和 name 必填' })
    }
    if ((singer !== undefined && typeof singer !== 'string') || (album !== undefined && typeof album !== 'string')) {
      return reply.code(400).send({ error: 'singer 和 album 必须为字符串' })
    }
    try {
      const target = await requireOrganizeTarget()
      const { targetPath } = await organizeFile(filePath.trim(), name.trim(), singer ?? '', album ?? '', target)
      return { status: 'ok', targetPath }
    } catch (err) {
      if (err instanceof OrganizeDirectoryError) return reply.code(409).send({ error: err.message })
      if (err instanceof DataPathError) return reply.code(400).send({ error: err.message })
      throw err
    }
  })
}
