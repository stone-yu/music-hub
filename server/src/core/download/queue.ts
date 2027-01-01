/**
 * 下载任务队列 — SQLite 持久化 + p-queue 内存调度（并发默认 3）
 *
 * 生命周期：pending → active → completed / completed_with_warnings / failed
 * 重启时把中断的 active 重新入队（requeueInterrupted）。
 */
import PQueue from 'p-queue'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { taskStore, initDb, type DownloadTaskDetails, type DownloadTaskRow, type TaskStatus } from '../db/index.js'
import { scrapeStore } from '../db/scrape.js'
import { taskImageUrl, readTaskDetails, toTaskView } from './task-view.js'
import { orchestrator } from '../orchestrator/index.js'
import { downloader, DownloadDirectoryError, requireDownloadDirectory } from './index.js'
import { fetchLyric, fetchCoverUrl } from '../adapters/metadata.js'
import {
  collectProviderDownloadMeta, enrichDownloadMetadata, mergeDownloadTagMeta,
} from './metadata.js'
import { config } from '../config.js'
import { logger } from '../logger.js'
import type { MusicInfo } from '../adapters/common.js'
import type { Quality } from '../source-engine/lx-env.js'
import type { FrozenScrapeTarget } from '../scrape/targets.js'

export interface EnqueueInput {
  platform: string
  musicInfo: MusicInfo
  quality: Quality
  primarySourceId?: string
  sourceIds?: string[]
  scrapeTargetSnapshot: FrozenScrapeTarget | null
}

const taskView = (row: DownloadTaskRow) => toTaskView(row, scrapeStore.findByDownloadTask(row.id))

class DownloadQueue extends EventEmitter {
  private queue = new PQueue({ concurrency: config.download.concurrency })
  private scheduled = new Set<string>()
  private controllers = new Map<string, AbortController>()

  setConcurrency(n: number): void {
    this.queue.concurrency = n
  }

  init(): void {
    initDb()
    scrapeStore.markInterrupted()
    const requeued = taskStore.requeueInterrupted()
    if (requeued > 0) logger.warn(`[queue] requeued ${requeued} interrupted task(s)`)
    this.resumePending()
  }

  resumePending(): void {
    if (!config.download.dir) return
    for (const row of taskStore.list({ status: 'pending', limit: 1000 })) {
      this.schedule(row.id)
    }
  }

  async ensureReady(): Promise<void> {
    await requireDownloadDirectory()
  }

  enqueue(input: EnqueueInput): string {
    if (!config.download.dir) throw new DownloadDirectoryError('未配置下载目录，请先在设置中配置')
    const id = randomUUID()
    const now = Date.now()
    const row: DownloadTaskRow = {
      id,
      keyword_source: input.platform,
      platform: input.platform,
      songmid: String(input.musicInfo.songmid),
      name: input.musicInfo.name,
      singer: input.musicInfo.singer,
      album: input.musicInfo.albumName ?? '',
      requested_quality: input.quality,
      actual_quality: null,
      actual_source: null,
      music_info: JSON.stringify({
        ...input,
      }),
      status: 'pending',
      progress: 0,
      file_path: null,
      file_size: null,
      warnings: null,
      error: null,
      created_at: now,
      updated_at: now,
    }
    taskStore.insert(row)
    this.emit('task:created', taskView(row))
    this.schedule(id)
    return id
  }

  private schedule(id: string): void {
    if (this.scheduled.has(id)) return
    this.scheduled.add(id)
    void this.queue.add(async () => {
      const controller = new AbortController()
      this.controllers.set(id, controller)
      try {
        await this.run(id, controller.signal)
      } finally {
        this.controllers.delete(id)
        this.scheduled.delete(id)
        // A canceled attempt may have been retried while its async work was unwinding.
        if (controller.signal.aborted && taskStore.get(id)?.status === 'pending') this.schedule(id)
      }
    })
  }

  private setStatus(id: string, status: TaskStatus, patch: Partial<DownloadTaskRow> = {}): void {
    taskStore.update(id, { status, ...patch })
    const row = taskStore.get(id)
    if (row) this.emit(`task:${status}`, taskView(row))
  }

  private async run(id: string, signal: AbortSignal): Promise<void> {
    const row = taskStore.get(id)
    if (!row || row.status !== 'pending' || !config.download.dir) return

    try {
      await requireDownloadDirectory()
      if (signal.aborted || taskStore.get(id)?.status !== 'pending') return
      const input = JSON.parse(row.music_info) as EnqueueInput
      const details: DownloadTaskDetails = { stage: 'resolving', transferProgress: null }
      const updateDetails = (patch: Partial<DownloadTaskRow> = {}, event = true) => {
        signal.throwIfAborted()
        taskStore.update(id, { ...patch, task_details: JSON.stringify(details) })
        const next = event && taskStore.get(id)
        if (next) this.emit('task:active', taskView(next))
      }
      this.setStatus(id, 'active', { progress: 0, task_details: JSON.stringify(details) })
      // 1) 编排器跨音源取 URL（同音质横向找遍 → 降级）
      const { result, attempts } = await orchestrator.resolveUrl({
        platform: input.platform,
        musicInfo: input.musicInfo,
        quality: input.quality,
        primarySourceId: input.primarySourceId,
        sourceIds: input.sourceIds,
      })
      logger.info({ id, attempts, toggled: result.toggled, actualPlatform: result.platform }, '[queue] url resolved')

      // 换源后：歌词/封面/标签都用实际命中的平台与歌曲对象（洛雪 toggleSource 行为）
      const effPlatform = result.platform
      const effMusicInfo = result.musicInfo as MusicInfo
      details.stage = 'metadata'
      details.sourceName = result.sourceName
      details.imageUrl = taskImageUrl(effMusicInfo.img)
      updateDetails({ actual_quality: result.quality, actual_source: result.toggled ? `${result.sourceId}@${result.platform}` : result.sourceId })

      // 2) 歌词 + 封面（best-effort，走平台官方接口，洛雪逻辑：不走音源）
      const [lyricRes, coverUrl] = await Promise.all([
        fetchLyric(effPlatform, effMusicInfo),
        fetchCoverUrl(effPlatform, effMusicInfo),
      ])
      const lyric = lyricRes?.lyric ?? null
      details.stage = 'transferring'
      const providerMeta = collectProviderDownloadMeta(input.musicInfo, effMusicInfo)
      let enrichment = { meta: {} } as Awaited<ReturnType<typeof enrichDownloadMetadata>>
      try {
        enrichment = await enrichDownloadMetadata(input.musicInfo, effMusicInfo, {
          cover: !coverUrl,
          lyric: !lyric,
        })
      } catch { /* metadata enrichment is best-effort */ }
      const tagMeta = mergeDownloadTagMeta(providerMeta, enrichment.meta)
      const finalCoverUrl = coverUrl || enrichment.coverUrl || null
      const finalLyric = lyric || enrichment.lyric || null
      const album = input.musicInfo.albumName?.trim() || effMusicInfo.albumName?.trim() || enrichment.album || ''
      details.imageUrl ??= taskImageUrl(finalCoverUrl)
      updateDetails()

      // 3) 下载 + 元数据（标题/歌手/专辑仍用原曲信息，保持用户搜索预期；封面/歌词用实际命中源）
      const outcome = await downloader.download(
        result.url,
        result.quality,
        {
          name: input.musicInfo.name,
          singer: input.musicInfo.singer,
          album,
          coverUrl: finalCoverUrl,
          lyric: finalLyric,
          ...tagMeta,
        },
        input.musicInfo,
        (received, total, percent) => {
          if (signal.aborted) return
          const measured = total > 0 ? Math.max(0, Math.min(100, percent)) : null
          if (measured !== details.transferProgress) {
            details.transferProgress = measured
            updateDetails({ progress: measured ?? 0 }, false)
          }
          this.emit('task:progress', { id, received, total, percent: measured ?? 0 })
        },
        {
          signal,
          onTagging: () => {
            details.stage = 'tagging'
            details.transferProgress = 100
            details.tagging = { state: 'active', reason: '正在写入音频标签' }
            updateDetails({ progress: 100 })
          },
          onPublishing: (tagWarnings, tags) => {
            details.stage = 'publishing'
            details.tagging = {
              state: tags === 'failed' ? 'failed' : tags === 'skipped' ? 'skipped' : tagWarnings.length ? 'completed_with_warnings' : 'completed',
              reason: tagWarnings.length ? tagWarnings.join('；') : null,
            }
            updateDetails()
          },
        },
      )
      signal.throwIfAborted()

      // 换源提示先入 warnings，再判定最终状态（换源本身即视为 with_warnings）
      if (result.toggled) outcome.warnings.push(`跨平台换源：${input.platform} → ${result.platform}（原平台取 URL 失败，自动换到同款歌曲）`)
      const finalStatus: TaskStatus = outcome.warnings.length ? 'completed_with_warnings' : 'completed'

      details.organizeHandoff = input.scrapeTargetSnapshot === null ? 'skipped' : 'pending'
      this.setStatus(id, finalStatus, {
        task_details: JSON.stringify(details),
        progress: 100,
        actual_quality: result.quality,
        actual_source: result.toggled ? `${result.sourceId}@${result.platform}` : result.sourceId,
        file_path: outcome.filePath,
        file_size: outcome.fileSize,
        warnings: outcome.warnings.length ? JSON.stringify(outcome.warnings) : null,
      })
      logger.info({ id, status: finalStatus, file: outcome.filePath, quality: result.quality, source: result.sourceId }, '[queue] done')
    } catch (err) {
      if (signal.aborted) return
      const error = err instanceof Error ? err.message : String(err)
      this.setStatus(id, 'failed', { error })
      logger.error({ id, error }, '[queue] failed')
    }
  }

  cancel(id: string): boolean {
    const row = taskStore.get(id)
    if (!row) return false
    if (row.status === 'pending' || (row.status === 'active' && readTaskDetails(row).stage !== 'publishing')) {
      this.controllers.get(id)?.abort()
      this.setStatus(id, 'canceled')
      return true
    }
    return false
  }

  retry(id: string): boolean {
    if (!config.download.dir) throw new DownloadDirectoryError('未配置下载目录，请先在设置中配置')
    const row = taskStore.get(id)
    if (!row) return false
    if (row.status === 'failed' || row.status === 'canceled' || row.status === 'completed_with_warnings') {
      if (scrapeStore.findByDownloadTask(id)) return false
      this.setStatus(id, 'pending', { progress: 0, error: null, warnings: null, actual_quality: null, actual_source: null, task_details: null, file_path: null, file_size: null })
      this.schedule(id)
      return true
    }
    return false
  }

  list(status?: TaskStatus) {
    return taskStore.list({ status, limit: 200 }).map(taskView)
  }

  get(id: string) {
    const row = taskStore.get(id)
    return row ? taskView(row) : undefined
  }

  remove(id: string): boolean {
    const row = taskStore.get(id)
    if (!row || (row.status === 'active' && readTaskDetails(row).stage === 'publishing')) return false
    this.controllers.get(id)?.abort()
    taskStore.delete(id)
    return true
  }

  stats() {
    return { pending: this.queue.pending, active: this.queue.size > 0 ? this.queue.pending : 0 }
  }
}

export const downloadQueue = new DownloadQueue()
