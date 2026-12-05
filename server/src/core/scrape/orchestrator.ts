/**
 * 刮削编排器 — 监听下载完成事件，自动整理文件入库 + 触发 Navidrome 扫描。
 *
 * 接入点：events.ts wireEvents() 调 attachToDownloadQueue(downloadQueue)，
 * 监听 task:completed 和 task:completed_with_warnings（两个独立事件）。
 *
 * 流程：organizeFile 移动到 {targetDir}/{artist}/{album}/ → startScanAndWait → library.refresh
 * 状态机：pending→organizing→organized→scanning→done（失败→failed）
 */
import { EventEmitter } from 'node:events'
import { logger } from '../logger.js'
import { emitEvent } from '../events.js'
import { scrapeStore, type ScrapeTaskRow, type ScrapeStatus } from '../db/scrape.js'
import { taskStore } from '../db/index.js'
import { readTaskDetails } from '../download/task-view.js'
import { organizeFile, requireOrganizeTarget, resolveOrganizeSource } from './organize.js'
import { readScrapeTargetSnapshot, snapshotScrapeTarget } from './targets.js'
import { navidromeClient } from '../navidrome/client.js'
import { library } from '../library/cache.js'

interface CompletedPayload {
  id: string
  filePath: string | null
  name: string
  singer: string
  album: string
  actualQuality?: string | null
}

class ScrapeOrchestrator extends EventEmitter {
  /** 由 events.ts wireEvents() 启动时调用一次 */
  attachToDownloadQueue(downloadQueue: EventEmitter): void {
    for (const evt of ['task:completed', 'task:completed_with_warnings'] as const) {
      downloadQueue.on(evt, (payload: CompletedPayload) => {
        void this.enqueueCompleted(payload).catch((err) => logger.error({ err: (err as Error).message }, '[scrape] enqueue failed'))
      })
    }
  }

  private async enqueueCompleted(payload: CompletedPayload): Promise<void> {
    if (!payload.filePath) return
    const task = taskStore.get(payload.id)
    if (!task || scrapeStore.findByDownloadTask(task.id)) return
    const details = readTaskDetails(task)
    try {
      // Pre-feature rows have no snapshot and use the current default, as before.
      const snapshot = readScrapeTargetSnapshot(task.music_info)
      const target = snapshot === undefined ? await snapshotScrapeTarget(undefined) : snapshot
      if (!target) {
        details.organizeHandoff = 'skipped'
        taskStore.update(task.id, { task_details: JSON.stringify(details) })
        return
      }
      if (!taskStore.get(task.id)) return
      await this.enqueue({
        downloadTaskId: payload.id,
        filePath: payload.filePath,
        name: payload.name,
        singer: payload.singer,
        album: payload.album,
        targetDir: target.dir,
      })
    } catch (err) {
      details.organizeHandoff = 'failed'
      details.organizeError = err instanceof Error ? err.message : String(err)
      taskStore.update(task.id, { task_details: JSON.stringify(details) })
      emitEvent('scrape:failed', { downloadTaskId: payload.id, error: details.organizeError })
    }
  }

  async enqueue(input: {
    downloadTaskId: string | null
    filePath: string
    name: string
    singer: string
    album: string
    targetDir?: string
  }): Promise<string | null> {
    const targetDir = input.targetDir ?? await requireOrganizeTarget()
    if (input.downloadTaskId && scrapeStore.findByDownloadTask(input.downloadTaskId)) return null
    const id = scrapeStore.createId()
    const row: ScrapeTaskRow = {
      id,
      download_task_id: input.downloadTaskId,
      file_path: input.filePath,
      name: input.name,
      singer: input.singer,
      album: input.album ?? '',
      target_dir: targetDir,
      target_path: null,
      status: 'pending',
      error: null,
      created_at: Date.now(),
      updated_at: Date.now(),
    }
    scrapeStore.insert(row)
    emitEvent('scrape:started', { id, downloadTaskId: input.downloadTaskId, name: input.name })
    void this.run(id)
    return id
  }

  /** 手动触发：对一个已完成的下载任务做刮削 */
  async enqueueByDownloadTask(downloadTaskId: string): Promise<string | null> {
    const task = taskStore.get(downloadTaskId)
    const snapshot = task ? readScrapeTargetSnapshot(task.music_info) : undefined
    // Manual organization remains available after automatic organization was disabled.
    const targetDir = await requireOrganizeTarget(snapshot?.dir)
    if (!task?.file_path) return null
    if (scrapeStore.findByDownloadTask(downloadTaskId)) {
      logger.info({ downloadTaskId }, '[scrape] already scraped, skip')
      return null
    }
    return this.enqueue({
      downloadTaskId,
      filePath: await resolveOrganizeSource(task.file_path),
      name: task.name,
      singer: task.singer,
      album: task.album,
      targetDir,
    })
  }

  private async run(id: string): Promise<void> {
    const row = scrapeStore.get(id)
    if (!row) return
    try {
      // 阶段1：整理移动
      scrapeStore.update(id, { status: 'organizing' })
      const { targetPath } = await organizeFile(row.file_path, row.name, row.singer, row.album, row.target_dir)
      scrapeStore.update(id, { status: 'organized', target_path: targetPath })
      emitEvent('scrape:organized', { id, downloadTaskId: row.download_task_id, targetPath })
      logger.info({ id, targetPath }, '[scrape] file organized')

      // 阶段2：触发 Navidrome 扫描 + 等待完成
      scrapeStore.update(id, { status: 'scanning' })
      emitEvent('scrape:scanning', { id, downloadTaskId: row.download_task_id })
      await navidromeClient.startScanAndWait(120_000, 3_000)

      scrapeStore.update(id, { status: 'done', scan_confirmed_at: Date.now() })
      emitEvent('scrape:done', { id, downloadTaskId: row.download_task_id })
      logger.info({ id }, '[scrape] done')
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err)
      scrapeStore.update(id, { status: 'failed', error })
      emitEvent('scrape:failed', { id, downloadTaskId: row.download_task_id, error })
      logger.error({ id, error }, '[scrape] run failed')
      return
    }
    // Cache refresh is separate from the confirmed Navidrome scan.
    library.refresh(false)
  }

  list(status?: ScrapeStatus) {
    return scrapeStore.list({ status, limit: 200 })
  }

  get(id: string) {
    return scrapeStore.get(id)
  }
}

export const scrapeOrchestrator = new ScrapeOrchestrator()
