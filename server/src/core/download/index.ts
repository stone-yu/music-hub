/**
 * 下载器 — 流式下载 + 进度 + 元数据嵌入
 *
 * 流程：orchestrator 取 URL → 流式下载到临时文件 → 探测格式 →
 *       嵌入封面(sharp 缩放) + 标签 + 歌词 → 落盘到最终路径。
 *
 * 元数据：MP3 用 node-id3；FLAC 用 flac-tagger。封面统一 sharp 缩放。
 */
import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import { pipeline } from 'node:stream/promises'
import needle from 'needle'
import sharp from 'sharp'
import NodeID3 from 'node-id3'
import { config, resolveMusicSubdirectory, resolveFileInDirectory } from '../config.js'
import { logger } from '../logger.js'
import type { MusicInfo } from '../adapters/common.js'
import type { Quality } from '../source-engine/lx-env.js'
import type { DownloadTagMetadata } from './metadata.js'

export interface DownloadMeta extends DownloadTagMetadata {
  name: string
  singer: string
  album?: string
  coverUrl?: string | null
  lyric?: string | null
}

export interface DownloadProgress {
  (received: number, total: number, percent: number): void
}

export interface DownloadOutcome {
  filePath: string
  fileSize: number
  format: 'mp3' | 'flac' | 'unknown'
  warnings: string[]
}

/** 从 URL 猜扩展名/格式 */
function guessFormat(url: string, contentType?: string): { ext: string; format: 'mp3' | 'flac' | 'unknown' } {
  const lower = url.split('?')[0]!.toLowerCase()
  const ct = (contentType ?? '').toLowerCase()
  if (lower.endsWith('.flac') || ct.includes('flac')) return { ext: 'flac', format: 'flac' }
  if (lower.endsWith('.mp3') || ct.includes('mpeg')) return { ext: 'mp3', format: 'mp3' }
  if (lower.endsWith('.m4a') || ct.includes('mp4') || ct.includes('m4a')) return { ext: 'm4a', format: 'unknown' }
  if (lower.endsWith('.wav')) return { ext: 'wav', format: 'unknown' }
  return { ext: 'mp3', format: 'mp3' }
}

export class DownloadDirectoryError extends Error {
  readonly statusCode = 409
}

export async function requireDownloadDirectory(create = false): Promise<string> {
  const configured = config.download.dir
  if (!configured) throw new DownloadDirectoryError('未配置下载目录，请先在设置中配置')
  try {
    const directory = await resolveMusicSubdirectory(configured, { create })
    if (!directory || configured !== config.download.dir) throw new Error('download directory changed')
    return directory
  } catch {
    throw new DownloadDirectoryError('下载目录不可用或已更改，请检查设置')
  }
}

function sanitizeFilename(name: string): string {
  return name.replace(/[/\\:*?"<>|\x00-\x1f\x7f]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 200)
}

function renderName(template: string, meta: DownloadMeta): string {
  return sanitizeFilename(
    template.replace(/\{name\}/g, meta.name).replace(/\{singer\}/g, meta.singer).replace(/\{album\}/g, meta.album ?? ''),
  )
}

/** 下载封面并用 sharp 缩放为指定尺寸 JPEG */
export async function fetchCover(coverUrl: string, size: number): Promise<Buffer | null> {
  try {
    const resp = await needle('get', coverUrl, { response_timeout: 15_000, follow_max: 3 })
    const raw = resp.body as Buffer
    if (!Buffer.isBuffer(raw) || raw.length < 100) return null
    return await sharp(raw).resize(size, size, { fit: 'cover' }).jpeg({ quality: 90 }).toBuffer()
  } catch (err) {
    logger.warn({ err: (err as Error).message }, '[download] cover fetch/resize failed')
    return null
  }
}

async function streamDownload(url: string, dest: string, onProgress?: DownloadProgress, signal?: AbortSignal): Promise<{ contentType?: string }> {
  const stream = needle.get(url, { response_timeout: 30_000, read_timeout: 60_000, follow_max: 5 })
  let total = 0
  let received = 0
  let contentType: string | undefined

  stream.on('header', (statusCode: number, headers: Record<string, string>) => {
    if (statusCode >= 400) stream.emit('error', new Error(`HTTP ${statusCode}`))
    total = parseInt(headers['content-length'] ?? '0') || 0
    contentType = headers['content-type']
  })
  if (onProgress) {
    stream.on('data', (chunk: Buffer) => {
      received += chunk.length
      onProgress(received, total, total ? Math.floor((received / total) * 100) : 0)
    })
  }

  await pipeline(stream, fs.createWriteStream(dest, { flags: 'wx', mode: 0o644 }), { signal })
  return { contentType }
}

/** MP3 标签嵌入 */
export function embedMp3(filePath: string, meta: DownloadMeta, cover: Buffer | null): void {
  const tags: NodeID3.Tags = {
    title: meta.name,
    artist: meta.singer,
    album: meta.album,
  }
  if (meta.albumArtist) tags.performerInfo = meta.albumArtist
  if (meta.genre) tags.genre = meta.genre
  if (meta.date) tags.year = meta.date.slice(0, 4)
  if (meta.trackNumber) tags.trackNumber = meta.trackTotal
    ? `${meta.trackNumber}/${meta.trackTotal}` : String(meta.trackNumber)
  if (meta.discNumber) tags.partOfSet = meta.discTotal
    ? `${meta.discNumber}/${meta.discTotal}` : String(meta.discNumber)
  if (meta.composer) tags.composer = meta.composer
  if (meta.lyricist) tags.textWriter = meta.lyricist
  if (meta.language) tags.language = meta.language
  if (meta.isrc) tags.ISRC = meta.isrc
  if (meta.bpm) tags.bpm = String(meta.bpm)
  if (meta.publisher) tags.publisher = meta.publisher
  if (meta.copyright) tags.copyright = meta.copyright
  if (meta.comment) tags.comment = { language: 'chi', text: meta.comment }
  if (meta.tags) tags.userDefinedText = [{ description: 'tags', value: meta.tags }]
  if (meta.lyric) tags.unsynchronisedLyrics = { language: 'chi', text: meta.lyric }
  if (cover) tags.image = { mime: 'image/jpeg', type: { id: 3, name: 'front cover' }, description: 'cover', imageBuffer: cover }
  const ok = NodeID3.write(tags, filePath)
  if (ok !== true) throw new Error('node-id3 write failed')
}

/** FLAC 标签嵌入（动态 import flac-tagger，避免无 flac 下载时也加载） */
export async function embedFlac(filePath: string, meta: DownloadMeta, cover: Buffer | null): Promise<void> {
  const { writeFlacTags } = await import('flac-tagger')
  const tagMap: Record<string, string> = {
    TITLE: meta.name,
    ARTIST: meta.singer,
  }
  if (meta.album) tagMap.ALBUM = meta.album
  if (meta.albumArtist) tagMap.ALBUMARTIST = meta.albumArtist
  if (meta.genre) tagMap.GENRE = meta.genre
  if (meta.date) tagMap.DATE = meta.date
  if (meta.trackNumber) tagMap.TRACKNUMBER = String(meta.trackNumber)
  if (meta.trackTotal) tagMap.TRACKTOTAL = String(meta.trackTotal)
  if (meta.discNumber) tagMap.DISCNUMBER = String(meta.discNumber)
  if (meta.discTotal) tagMap.DISCTOTAL = String(meta.discTotal)
  if (meta.composer) tagMap.COMPOSER = meta.composer
  if (meta.lyricist) tagMap.LYRICIST = meta.lyricist
  if (meta.language) tagMap.LANGUAGE = meta.language
  if (meta.isrc) tagMap.ISRC = meta.isrc
  if (meta.bpm) tagMap.BPM = String(meta.bpm)
  if (meta.compilation !== null && meta.compilation !== undefined) tagMap.COMPILATION = String(meta.compilation)
  if (meta.publisher) tagMap.PUBLISHER = meta.publisher
  if (meta.copyright) tagMap.COPYRIGHT = meta.copyright
  if (meta.comment) tagMap.COMMENT = meta.comment
  if (meta.tags) tagMap.TAGS = meta.tags
  if (meta.lyric) tagMap.LYRICS = meta.lyric
  await writeFlacTags(
    {
      tagMap,
      ...(cover ? { picture: { buffer: cover, mime: 'image/jpeg', description: 'cover' } } : {}),
    },
    filePath,
  )
}

export const downloader = {
  /**
   * 下载并嵌入元数据。part-fail 语义：下载成功但封面/标签失败 → warnings 非空。
   */
  async download(
    url: string,
    _quality: Quality,
    meta: DownloadMeta,
    musicInfo: MusicInfo,
    onProgress?: DownloadProgress,
    lifecycle?: {
      signal?: AbortSignal
      onTagging?: () => void
      onPublishing?: (tagWarnings: string[], tags: 'written' | 'failed' | 'skipped') => void
    },
  ): Promise<DownloadOutcome> {
    void musicInfo
    const signal = lifecycle?.signal
    signal?.throwIfAborted()
    const warnings: string[] = []
    const dir = await requireDownloadDirectory(true)
    const baseName = renderName(config.download.nameTemplate, meta) || 'track'
    const tmpPath = await resolveFileInDirectory(dir, `.download-${randomUUID()}.tmp`, { mustExist: false })
    try {
      // Tag the unique staging file before publishing it to the final name.
      const { contentType } = await streamDownload(url, tmpPath, onProgress, signal)
      signal?.throwIfAborted()
      lifecycle?.onTagging?.()
      const { ext, format } = guessFormat(url, contentType)
      let cover: Buffer | null = null
      if (config.download.embedCover && meta.coverUrl) {
        cover = await fetchCover(meta.coverUrl, config.download.coverSize)
        if (!cover) warnings.push('封面获取/处理失败')
      }
      const lyricMeta: DownloadMeta = { ...meta, lyric: config.download.embedLyric ? meta.lyric : null }
      await resolveFileInDirectory(dir, tmpPath)
      let tags: 'written' | 'failed' | 'skipped' = format === 'unknown' ? 'skipped' : 'written'
      try {
        if (format === 'mp3') embedMp3(tmpPath, lyricMeta, cover)
        else if (format === 'flac') await embedFlac(tmpPath, lyricMeta, cover)
        else warnings.push(`未知格式(${ext})，跳过标签嵌入`)
      } catch (err) {
        tags = 'failed'
        warnings.push(`标签嵌入失败: ${(err as Error).message}`)
        logger.warn({ err: (err as Error).message }, '[download] tag embed failed')
      }
      if (await requireDownloadDirectory() !== dir) throw new DownloadDirectoryError('下载目录已更改，请重试')
      const finalPath = await resolveFileInDirectory(dir, `${baseName}.${ext}`, { mustExist: false })
      await resolveFileInDirectory(dir, tmpPath)
      const stat = await fs.promises.lstat(tmpPath)
      if (!stat.isFile() || config.download.dir !== dir) throw new DownloadDirectoryError('下载目录已更改，请重试')
      signal?.throwIfAborted()
      lifecycle?.onPublishing?.(warnings, tags)
      await fs.promises.rename(tmpPath, finalPath)
      return { filePath: finalPath, fileSize: stat.size, format, warnings }
    } finally {
      // The directory may have changed during the download; never clean up through a link.
      try {
        await resolveFileInDirectory(dir, tmpPath)
        await fs.promises.unlink(tmpPath)
      } catch { /* missing or no longer safe */ }
    }
  },
}
