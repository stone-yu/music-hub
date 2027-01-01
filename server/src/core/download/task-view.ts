import path from 'node:path'
import type { DownloadTaskDetails, DownloadTaskRow } from '../db/index.js'
import type { ScrapeTaskRow } from '../db/scrape.js'
import { readScrapeTargetSnapshot } from '../scrape/targets.js'
import { sourceEngine } from '../source-engine/index.js'

// These are existing provider artwork hosts, not a server-side image proxy.
const ART_HOSTS = /^(?:(?:p\d+(?:-[a-z0-9-]+)?|s\d+)\.music\.126\.net|y\.gtimg\.cn|qpic\.y\.qq\.com|music-file\.y\.qq\.com|img\d*\.kuwo\.cn|imge?\.kugou\.com|imgessl\.kugou\.com|d\.musicapp\.migu\.cn)$/i

export function taskImageUrl(value: unknown): string | null {
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value) || /[\s\\]/u.test(value)) return null
  try {
    const url = new URL(value)
    if (!ART_HOSTS.test(url.hostname) || url.username || url.password || url.port) return null
    url.protocol = 'https:'
    url.hash = ''
    return url.href
  } catch {
    return null
  }
}

export function readTaskDetails(row: DownloadTaskRow): DownloadTaskDetails {
  return row.task_details ? JSON.parse(row.task_details) as DownloadTaskDetails : {}
}

type PhaseState = 'pending' | 'active' | 'completed' | 'completed_with_warnings' | 'failed' | 'skipped' | 'canceled' | 'unknown'
const phase = (state: PhaseState, progress: number | null = null, reason: string | null = null) => ({ state, progress, reason })
const DOWNLOAD_STAGE = {
  resolving: '正在匹配音源和音质',
  metadata: '正在获取封面及歌词',
  transferring: '正在下载音频',
  tagging: '音频已接收，正在写入标签',
  publishing: '正在保存文件',
}

function scrapePhases(row: DownloadTaskRow, sc: ScrapeTaskRow | undefined, details: DownloadTaskDetails, targetMode: 'selected' | 'none' | 'legacy') {
  const done = phase('completed', 100)
  const pending = phase('pending')
  const noOrganize = phase('skipped', null, '未整理入库，未执行扫描')
  if (sc) {
    const failure = phase('failed', null, sc.error)
    switch (sc.status) {
      case 'pending': return { organize: pending, scan: pending }
      case 'organizing': return { organize: phase('active', null, '正在移动文件到整理目录'), scan: pending }
      case 'organized': return { organize: done, scan: pending }
      case 'scanning': return { organize: done, scan: phase('active', null, '正在等待 Navidrome 确认扫描完成') }
      case 'done': return { organize: done, scan: sc.scan_confirmed_at != null ? done : phase('unknown', null, '历史任务未记录扫描确认结果') }
      case 'failed': return sc.target_path ? { organize: done, scan: failure } : { organize: failure, scan: noOrganize }
      case 'skipped': return { organize: phase('skipped', null, sc.error), scan: noOrganize }
    }
  }
  if (targetMode === 'none' || details.organizeHandoff === 'skipped') {
    return { organize: phase('skipped', null, '未选择自动整理目录'), scan: noOrganize }
  }
  if (row.status === 'failed' || row.status === 'canceled') {
    return { organize: phase('skipped', null, '下载未完成'), scan: noOrganize }
  }
  if (details.organizeHandoff === 'failed') {
    return { organize: phase('failed', null, details.organizeError ?? null), scan: noOrganize }
  }
  if (details.organizeHandoff === 'pending' || row.status === 'pending' || row.status === 'active') {
    return { organize: pending, scan: pending }
  }
  const unrecorded = phase('unknown', null, '历史任务未记录此阶段')
  return { organize: unrecorded, scan: unrecorded }
}

export function toTaskView(row: DownloadTaskRow, scrape?: ScrapeTaskRow) {
  const details = readTaskDetails(row)
  const input = JSON.parse(row.music_info) as { musicInfo?: { img?: unknown } }
  const snapshot = readScrapeTargetSnapshot(row.music_info)
  const scrapeTargetMode = snapshot === undefined ? 'legacy' : snapshot === null ? 'none' : 'selected'
  const warnings = row.warnings ? JSON.parse(row.warnings) as string[] : []
  const finished = row.status === 'completed' || row.status === 'completed_with_warnings'
  const measured = details.transferProgress === undefined ? (row.progress > 0 ? row.progress : null) : details.transferProgress
  const download = phase(row.status, finished ? 100 : measured, row.error ?? (
    row.status === 'canceled' ? '用户取消了下载' :
    row.status === 'active' && details.stage ? DOWNLOAD_STAGE[details.stage] :
    finished && warnings.length ? warnings.join('；') : null
  ))
  const tagging = details.tagging
    ? phase(details.tagging.state === 'active' && (row.status === 'failed' || row.status === 'canceled') ? row.status : details.tagging.state,
      details.tagging.state === 'completed' || details.tagging.state === 'completed_with_warnings' ? 100 : null,
      details.tagging.reason ?? (row.status === 'failed' ? row.error : row.status === 'canceled' ? '用户取消了下载' : null))
    : finished ? phase('unknown', null, '未记录标签写入结果')
      : row.status === 'failed' || row.status === 'canceled' ? phase('skipped', null, '下载未完成') : phase('pending')
  const { organize, scan } = scrapePhases(row, scrape, details, scrapeTargetMode)
  // Old rows stored source ID or source ID + '@platform'. Use only the matching registered source, never the requested source.
  const sourceName = row.actual_source && (sourceEngine.get(row.actual_source) ?? sourceEngine.get(row.actual_source.split('@')[0]!))?.info.name
  return {
    id: row.id,
    platform: row.platform,
    songmid: row.songmid,
    name: row.name,
    singer: row.singer,
    album: row.album,
    requestedQuality: row.requested_quality,
    actualQuality: row.actual_quality,
    actualSource: row.actual_source,
    actualSourceName: details.sourceName ?? sourceName ?? null,
    imageUrl: taskImageUrl(details.imageUrl) ?? taskImageUrl(input.musicInfo?.img),
    scrapeTarget: snapshot ?? null,
    scrapeTargetMode,
    scrapeDirectory: scrape?.target_path ? path.dirname(scrape.target_path) : scrape?.target_dir || snapshot?.dir || null,
    scrapeFilePath: scrape?.target_path || null,
    status: row.status,
    progress: row.progress,
    filePath: row.file_path,
    fileSize: row.file_size,
    warnings,
    error: row.error,
    scrape_status: scrape?.status ?? null,
    phases: { download, organize: { ...organize, tagging }, scan },
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}
