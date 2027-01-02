import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { LocalTrackMetadata, LocalTrackService } from './local-track.js'
import type { createTrackCandidateLookup } from '../search/candidates.js'

export const SCRAPE_TAG_FIELDS = [
  'title', 'artist', 'album', 'albumArtist', 'genre', 'date', 'trackNumber', 'trackTotal',
  'discNumber', 'discTotal', 'composer', 'lyricist', 'language', 'isrc', 'bpm', 'compilation',
  'publisher', 'copyright', 'comment', 'tags', 'lyrics',
] as const
export type ScrapeTagField = (typeof SCRAPE_TAG_FIELDS)[number]
export type ScrapeField = 'cover' | ScrapeTagField
export const SCRAPE_FIELDS: readonly ScrapeField[] = ['cover', ...SCRAPE_TAG_FIELDS]
const NON_LYRICS_TAG_FIELDS = SCRAPE_TAG_FIELDS.filter(field => field !== 'lyrics')
const AUDIO_EXTENSIONS = new Set(['.mp3', '.flac', '.m4a', '.aac', '.ogg', '.oga', '.wav', '.ape', '.opus', '.wma', '.aiff', '.aif', '.dsf', '.dff', '.alac'])
const WRITABLE_EXTENSIONS = new Set(['.mp3', '.flac'])
const MAX_SELECTION_ENTRIES = 1000
const MAX_RESULT_KEEP = 50

export class MusicScraperError extends Error {
  constructor(readonly statusCode: number, message: string, readonly code = 'music_scraper_error') {
    super(message)
  }
}

type Mapping = { remoteDir: string; localDir: string }
type MappingSnapshot = { mappings: readonly Mapping[]; revision?: string }
type LocalTracks = Pick<LocalTrackService, 'readByPath' | 'updateByPath' | 'readCoverByPath'>
type CandidateLookup = ReturnType<typeof createTrackCandidateLookup>
type PreparedCover = { status: 200; jpeg: Buffer } | { status: number; error: string }
type CandidateSong = {
  name?: string
  singer?: string
  albumName?: string
  img?: string
  date?: string
  trackNumber?: string
  discNumber?: string
  candidateId?: string
  coverCandidateId?: string
  tags?: Record<string, unknown>
}
type CandidateEntry = { platform: string; song: CandidateSong }

export interface MusicScraperDependencies {
  getMappings: () => MappingSnapshot
  localTracks: LocalTracks
  createCandidateLookup: () => CandidateLookup
  prepareCover: (source: unknown) => Promise<PreparedCover>
  musicRoot: string
  onUpdated?: (updated: number) => void
  jobStore?: ScraperJobStore
  concurrency?: number
  maxFiles?: number
}

export type ScraperJobStatus = 'running' | 'done' | 'failed'
export type ScraperResultStatus = 'updated' | 'skipped' | 'failed'
export interface ScraperChange {
  field: string
  before: string | null
  after: string | null
}
export interface ScraperResult {
  order: number
  path: string
  fileName: string
  status: ScraperResultStatus
  applied: string[]
  missing: string[]
  changes: ScraperChange[]
  title?: string
  matched?: { platform: string; name: string; singer: string; album?: string }
  error?: string
}
interface InternalJob {
  id: string
  status: ScraperJobStatus
  root: string
  fields: ScrapeField[]
  total: number
  completed: number
  updated: number
  skipped: number
  failed: number
  results: ScraperResult[]
  createdAt: number
  customTags?: string
  finishedAt?: number
  error?: string
}
export interface ScraperJobView {
  id: string
  status: ScraperJobStatus
  root: string
  fields: ScrapeField[]
  total: number
  completed: number
  updated: number
  skipped: number
  failed: number
  results: ScraperResult[]
  createdAt: number
  finishedAt?: number
  error?: string
}
export interface ScraperJobStore {
  save(job: ScraperJobView): void
  get(id: string): ScraperJobView | undefined
  list(limit?: number): ScraperJobView[]
}

function isAudioFileName(value: string): boolean {
  return AUDIO_EXTENSIONS.has(path.posix.extname(value).toLowerCase())
}

function formatOf(name: string): string {
  return path.posix.extname(name).replace('.', '').toUpperCase() || 'AUDIO'
}

function normalizeRelative(value: unknown, { allowRoot = false }: { allowRoot?: boolean } = {}): string {
  let input: string
  if (value === undefined || value === null) input = ''
  else if (typeof value === 'string') input = value
  else throw new MusicScraperError(400, '路径格式无效')
  if (input === '.' || input === '') {
    if (allowRoot) return ''
    throw new MusicScraperError(400, '请选择有效的文件路径')
  }
  if (input.length > 2048 || /[\u0000-\u001f\u007f\\]/u.test(input) || input.startsWith('/') || input.endsWith('/')) {
    throw new MusicScraperError(400, '路径格式无效')
  }
  const parts = input.split('/')
  if (parts.some(part => !part || part === '.' || part === '..' || part.includes(':'))) {
    throw new MusicScraperError(400, '路径格式无效')
  }
  return parts.join('/')
}

function normalizeFields(value: unknown): ScrapeField[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 64) {
    throw new MusicScraperError(400, '请选择要刮削的内容')
  }
  const fields = new Set<ScrapeField>()
  for (const entry of value) {
    if (typeof entry !== 'string') throw new MusicScraperError(400, '刮削内容格式无效')
    if (entry === 'image' || entry === 'picture') {
      fields.add('cover')
      continue
    }
    if (entry === 'tags' || entry === 'allTags') {
      for (const field of NON_LYRICS_TAG_FIELDS) fields.add(field)
      continue
    }
    if (!(SCRAPE_FIELDS as readonly string[]).includes(entry)) {
      throw new MusicScraperError(400, `不支持的刮削内容：${entry}`)
    }
    fields.add(entry as ScrapeField)
  }
  return SCRAPE_FIELDS.filter(field => fields.has(field))
}

function relativeToMusicRoot(musicRoot: string, localDir: string): string {
  const relative = path.relative(path.resolve(musicRoot), path.resolve(localDir))
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return ''
  return relative.split(path.sep).join('/')
}

function normalizeText(value: unknown): string {
  return String(value ?? '').normalize('NFKC').toLowerCase().replace(/[\s\-_.,，。:：;；'"“”‘’()（）[\]【】]/gu, '')
}

function normalizeCustomTags(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value !== 'string') throw new MusicScraperError(400, '自定义标签格式无效')
  const text = value.trim()
  if (!text) return undefined
  if (text.length > 4096 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(text)) {
    throw new MusicScraperError(400, '自定义标签格式无效')
  }
  return text
}

function mergeTagText(...values: unknown[]): string | undefined {
  const parts: string[] = []
  const seen = new Set<string>()
  for (const value of values) {
    if (typeof value !== 'string') continue
    for (const raw of value.split(/[;；,，]/u)) {
      const part = raw.trim()
      if (!part || part.length > 256 || seen.has(part)) continue
      const joined = parts.length ? `${parts.join(';')};${part}` : part
      if (joined.length > 4096) continue
      seen.add(part)
      parts.push(part)
    }
  }
  return parts.length ? parts.join(';') : undefined
}

function fileNameTitle(relative: string): string {
  return path.posix.basename(relative, path.posix.extname(relative)).replace(/[_]+/gu, ' ').trim()
}

function remotePathFor(remoteDir: string, relative: string): string {
  const base = remoteDir.replace(/\/+$/u, '')
  if (base === '' || base === '/') return `/${relative}`
  if (base === '.') return relative
  return `${base}/${relative}`
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : '操作失败'
}

function flattenCandidates(result: { results?: unknown }): CandidateEntry[] {
  const entries: CandidateEntry[] = []
  const groups = Array.isArray(result.results) ? result.results : []
  for (const rawGroup of groups) {
    if (!rawGroup || typeof rawGroup !== 'object') continue
    const group = rawGroup as { platform?: unknown; ok?: unknown; list?: unknown }
    if (group.ok === false || typeof group.platform !== 'string' || !Array.isArray(group.list)) continue
    for (const rawSong of group.list) {
      if (rawSong && typeof rawSong === 'object') entries.push({ platform: group.platform, song: rawSong as CandidateSong })
    }
  }
  return entries
}

function chooseBestCandidate(entries: CandidateEntry[], info: LocalTrackMetadata, relative: string): CandidateEntry | undefined {
  const title = normalizeText(info.title || fileNameTitle(relative))
  const artist = normalizeText(info.artist)
  const album = normalizeText(info.album)
  let best: CandidateEntry | undefined
  let bestScore = 0
  for (const entry of entries) {
    const song = entry.song
    const candidateTitle = normalizeText(song.name || song.tags?.title)
    const candidateArtist = normalizeText(song.singer || song.tags?.artist)
    const candidateAlbum = normalizeText(song.albumName || song.tags?.album)
    let score = 0
    if (title && candidateTitle) {
      if (candidateTitle === title) score += 100
      else if (candidateTitle.includes(title) || title.includes(candidateTitle)) score += 60
      else if (title.length >= 2 && candidateTitle.length >= 2 && title.slice(0, 2) === candidateTitle.slice(0, 2)) score += 10
    }
    if (artist && candidateArtist) {
      if (candidateArtist === artist) score += 50
      else if (candidateArtist.includes(artist) || artist.includes(candidateArtist)) score += 25
    }
    if (album && candidateAlbum) {
      if (candidateAlbum === album) score += 15
      else if (candidateAlbum.includes(album) || album.includes(candidateAlbum)) score += 5
    }
    if (score > bestScore) {
      bestScore = score
      best = entry
    }
  }
  return bestScore > 0 ? best : undefined
}

function candidateFieldValue(song: CandidateSong, field: ScrapeField): string | number | undefined {
  const tags = song.tags && typeof song.tags === 'object' ? song.tags : {}
  let value: unknown
  switch (field) {
    case 'title': value = tags.title ?? song.name; break
    case 'artist': value = tags.artist ?? song.singer; break
    case 'album': value = tags.album ?? song.albumName; break
    case 'date': value = tags.date ?? song.date; break
    case 'trackNumber': value = tags.trackNumber ?? song.trackNumber; break
    case 'discNumber': value = tags.discNumber ?? song.discNumber; break
    default: value = tags[field]; break
  }
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed || undefined
  }
  return undefined
}

function searchKeywords(info: LocalTrackMetadata, relative: string): string[] {
  const title = String(info.title || '').trim() || fileNameTitle(relative)
  const artist = String(info.artist || '').trim()
  const filename = fileNameTitle(relative)
  const list = [title && artist ? `${title} ${artist}` : title, title, filename]
    .map(query => query.trim().slice(0, 150))
    .filter(Boolean)
  return [...new Set(list)]
}

function candidateSummary(entry: CandidateEntry): NonNullable<ScraperResult['matched']> {
  return {
    platform: entry.platform,
    name: String(entry.song.name || entry.song.tags?.title || ''),
    singer: String(entry.song.singer || entry.song.tags?.artist || ''),
    ...(entry.song.albumName || entry.song.tags?.album ? { album: String(entry.song.albumName || entry.song.tags?.album) } : {}),
  }
}

async function ensureInsideRoot(rootDir: string, relative: string, kind: 'dir' | 'file'): Promise<string> {
  let rootStat
  try { rootStat = await fs.lstat(rootDir) } catch { throw new MusicScraperError(409, '曲库本地目录不存在，请检查目录映射') }
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new MusicScraperError(409, '曲库本地目录不可用，请检查目录映射')
  const parts = relative ? relative.split('/') : []
  let cursor = rootDir
  for (let index = 0; index < parts.length; index++) {
    cursor = path.join(cursor, parts[index]!)
    let stat
    try { stat = await fs.lstat(cursor) } catch { throw new MusicScraperError(404, '目录或文件不存在，请刷新后重试') }
    if (stat.isSymbolicLink()) throw new MusicScraperError(400, '不允许访问符号链接路径')
    const last = index === parts.length - 1
    if (last) {
      if (kind === 'file' && !stat.isFile()) throw new MusicScraperError(400, '所选路径不是普通文件')
      if (kind === 'dir' && !stat.isDirectory()) throw new MusicScraperError(400, '所选路径不是目录')
    } else if (!stat.isDirectory()) {
      throw new MusicScraperError(400, '路径中的目录不存在')
    }
  }
  return cursor
}

async function countAudioFiles(directory: string, limit: number): Promise<number> {
  let count = 0
  const walk = async (current: string): Promise<void> => {
    if (count >= limit) return
    let entries
    try { entries = await fs.readdir(current, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      if (count >= limit) return
      if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) await walk(full)
      else if (entry.isFile() && isAudioFileName(entry.name)) count++
    }
  }
  await walk(directory)
  return count
}

function jobView(job: InternalJob): ScraperJobView {
  const results = [...job.results].sort((a, b) => a.order - b.order)
  return {
    id: job.id,
    status: job.status,
    root: job.root,
    fields: [...job.fields],
    total: job.total,
    completed: job.completed,
    updated: job.updated,
    skipped: job.skipped,
    failed: job.failed,
    results,
    createdAt: job.createdAt,
    ...(job.finishedAt ? { finishedAt: job.finishedAt } : {}),
    ...(job.error ? { error: job.error } : {}),
  }
}

export function createMusicScraperService(deps: MusicScraperDependencies) {
  const jobs = new Map<string, InternalJob>()
  const concurrency = Math.max(1, Math.min(4, deps.concurrency ?? 2))
  const maxFiles = deps.maxFiles ?? 2000
  const persist = (job: InternalJob): void => {
    try { deps.jobStore?.save(jobView(job)) } catch { /* history persistence must not fail scraping */ }
  }

  function mappings(): Mapping[] {
    return [...deps.getMappings().mappings]
  }

  function rootsView() {
    return mappings().map(mapping => ({
      id: mapping.remoteDir,
      name: mapping.remoteDir === '.' ? '曲库根目录' : mapping.remoteDir,
      localPath: relativeToMusicRoot(deps.musicRoot, mapping.localDir) || '(曲库根目录)',
    }))
  }

  function selectMapping(root: unknown): Mapping {
    const list = mappings()
    if (!list.length) {
      throw new MusicScraperError(409, '尚未配置曲库本地目录映射，请先在「系统设置 → 刮削」中配置曲库歌曲刮削目录映射')
    }
    if (root === undefined || root === null || root === '') {
      return list[0]!
    }
    if (typeof root !== 'string') throw new MusicScraperError(400, '曲库目录格式无效')
    const mapping = list.find(item => item.remoteDir === root)
    if (!mapping) throw new MusicScraperError(404, '所选曲库目录已不存在，请刷新后重试')
    return mapping
  }

  function pruneJobs(): void {
    if (jobs.size < MAX_RESULT_KEEP) return
    for (const [id, job] of jobs) {
      if (jobs.size < MAX_RESULT_KEEP) break
      if (job.status !== 'running') jobs.delete(id)
    }
  }

  async function walkAudio(rootDir: string, relativeDir: string, add: (relativeFile: string) => void): Promise<void> {
    const directory = await ensureInsideRoot(rootDir, relativeDir, 'dir')
    let entries
    try { entries = await fs.readdir(directory, { withFileTypes: true }) } catch { throw new MusicScraperError(404, '目录不存在，请刷新后重试') }
    entries.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true }))
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue
      const child = relativeDir ? `${relativeDir}/${entry.name}` : entry.name
      if (entry.isDirectory()) await walkAudio(rootDir, child, add)
      else if (entry.isFile() && isAudioFileName(entry.name)) add(child)
    }
  }

  async function expandSelection(mapping: Mapping, files: string[], directories: string[]): Promise<string[]> {
    const expanded: string[] = []
    const seen = new Set<string>()
    const add = (relative: string) => {
      if (seen.has(relative)) return
      if (expanded.length >= maxFiles) throw new MusicScraperError(400, `一次最多处理 ${maxFiles} 首歌曲，请缩小目录范围`)
      seen.add(relative)
      expanded.push(relative)
    }
    for (const file of files) add(file)
    for (const directory of directories) await walkAudio(mapping.localDir, directory, add)
    return expanded
  }

  async function scrapeFile(
    mapping: Mapping,
    relative: string,
    order: number,
    fields: readonly ScrapeField[],
    customTags?: string,
  ): Promise<ScraperResult> {
    const fileName = path.posix.basename(relative)
    const remotePath = remotePathFor(mapping.remoteDir, relative)
    const base = {
      order, path: relative, fileName, applied: [] as string[], missing: [] as string[],
      changes: [] as ScraperChange[],
    }
    let info: LocalTrackMetadata
    try {
      await ensureInsideRoot(mapping.localDir, relative, 'file')
      info = await deps.localTracks.readByPath({ path: remotePath })
    } catch (error) {
      return { ...base, status: 'failed', error: errorMessage(error) }
    }
    const writable = new Set<string>(info.capabilities?.writableFields ?? [])
    if (!info.editable || writable.size === 0) {
      return { ...base, status: 'skipped', error: '该文件不支持安全写回（仅支持单链接 MP3 / FLAC）' }
    }
    let best: CandidateEntry | undefined
    let entries: CandidateEntry[] = []
    const lookup = deps.createCandidateLookup()
    try {
      for (const keyword of searchKeywords(info, relative)) {
        const result = await lookup.search(keyword, 3)
        entries = flattenCandidates(result)
        best = chooseBestCandidate(entries, info, relative)
        if (best) break
      }
    } catch (error) {
      return { ...base, status: 'failed', error: `搜索候选失败：${errorMessage(error)}` }
    }
    if (!best) return { ...base, status: 'skipped', error: '未找到匹配的候选歌曲' }
    const matched = candidateSummary(best)
    const selected = new Set(fields)
    const candidateTags = candidateFieldValue(best.song, 'tags')
    const mergedTags = selected.has('tags') && (candidateTags !== undefined || customTags)
      ? mergeTagText((info as unknown as Record<string, unknown>).tags, candidateTags, customTags)
      : undefined
    let fallbackGenre: string | number | undefined
    if (selected.has('genre') && candidateFieldValue(best.song, 'genre') === undefined) {
      const explicit = chooseBestCandidate(
        entries.filter(entry => candidateFieldValue(entry.song, 'genre') !== undefined),
        info,
        relative,
      )
      const explicitValue = explicit ? candidateFieldValue(explicit.song, 'genre') : undefined
      if (explicitValue !== undefined) {
        fallbackGenre = explicitValue
      } else {
        const txEntry = chooseBestCandidate(entries.filter(entry => entry.platform === 'tx'), info, relative)
        const candidateId = txEntry?.song.candidateId
        if (candidateId && typeof lookup.genre === 'function') {
          try {
            const genre = (await lookup.genre(candidateId)).genre
            if (typeof genre === 'string' && genre.trim()) fallbackGenre = genre.trim()
          } catch { /* genre enrichment is best-effort */ }
        }
      }
    }
    const tags: Record<string, string | number> = {}
    const applied: string[] = []
    const missing: string[] = []
    for (const field of fields) {
      if (field === 'cover' || field === 'lyrics') continue
      const value = field === 'tags'
        ? mergedTags
        : field === 'genre' && fallbackGenre !== undefined
          ? fallbackGenre
          : candidateFieldValue(best.song, field)
      if (value === undefined) { missing.push(field); continue }
      if (!writable.has(field)) { missing.push(field); continue }
      tags[field] = value
      applied.push(field)
      const previous = (info as unknown as Record<string, unknown>)[field]
      if (String(previous ?? '') !== String(value)) {
        base.changes.push({
          field,
          before: previous === null || previous === undefined || previous === '' ? null : String(previous),
          after: String(value),
        })
      }
    }
    let cover: { mimeType: 'image/jpeg'; base64: string } | undefined
    if (selected.has('cover')) {
      const coverUrl = best.song.coverCandidateId ? lookup.takeCoverUrl(best.song.coverCandidateId) : undefined
      if (!coverUrl) {
        missing.push('cover')
      } else {
        try {
          const prepared = await deps.prepareCover(coverUrl)
          if (prepared.status === 200 && 'jpeg' in prepared) {
            cover = { mimeType: 'image/jpeg', base64: prepared.jpeg.toString('base64') }
            applied.push('cover')
            base.changes.push({ field: 'cover', before: info.hasArtwork ? '已有封面' : null, after: '已更新封面' })
          } else missing.push('cover')
        } catch { missing.push('cover') }
      }
    }
    if (selected.has('lyrics')) {
      if (!best.song.candidateId) {
        missing.push('lyrics')
      } else {
        try {
          const result = await lookup.lyrics(best.song.candidateId)
          if (result.lyrics && writable.has('lyrics')) {
            tags.lyrics = result.lyrics
            applied.push('lyrics')
            const previous = typeof info.lyrics === 'string' ? info.lyrics : ''
            if (previous !== result.lyrics) {
              base.changes.push({
                field: 'lyrics',
                before: previous ? `已有歌词（${previous.length} 字）` : null,
                after: `已写入歌词（${result.lyrics.length} 字）`,
              })
            }
          } else missing.push('lyrics')
        } catch { missing.push('lyrics') }
      }
    }
    if (!applied.length) {
      return { ...base, status: 'skipped', matched, missing, error: '候选未提供所选字段可写入的内容' }
    }
    try {
      const updated = await deps.localTracks.updateByPath({
        path: remotePath,
        fingerprint: info.fingerprint,
        ...(Object.keys(tags).length ? { tags } : {}),
        ...(cover ? { cover } : {}),
      })
      return {
        ...base,
        status: 'updated',
        applied,
        missing,
        matched,
        ...(updated.title ? { title: updated.title } : {}),
      }
    } catch (error) {
      return { ...base, changes: [], status: 'failed', applied: [], missing, matched, error: errorMessage(error) }
    }
  }

  async function resolveFileQuery(query: { root?: unknown; path?: unknown }) {
    const mapping = selectMapping(query.root)
    const relative = normalizeRelative(query.path)
    if (!isAudioFileName(relative)) throw new MusicScraperError(400, '只能查看音频文件')
    await ensureInsideRoot(mapping.localDir, relative, 'file')
    return { relative, remotePath: remotePathFor(mapping.remoteDir, relative) }
  }

  async function runJob(job: InternalJob, mapping: Mapping, files: string[], directories: string[]): Promise<void> {
    job.status = 'running'
    try {
      const expanded = await expandSelection(mapping, files, directories)
      if (!expanded.length) throw new MusicScraperError(400, '没有选中可刮削的音频文件')
      job.total = expanded.length
      persist(job)
      let cursor = 0
      const worker = async () => {
        for (;;) {
          const index = cursor++
          if (index >= expanded.length) return
          const result = await scrapeFile(mapping, expanded[index]!, index, job.fields, job.customTags)
          job.completed++
          if (result.status === 'updated') job.updated++
          else if (result.status === 'skipped') job.skipped++
          else job.failed++
          job.results.push(result)
          persist(job)
        }
      }
      await Promise.all(Array.from({ length: Math.min(concurrency, expanded.length) }, () => worker()))
      job.status = 'done'
      job.finishedAt = Date.now()
      persist(job)
      if (job.updated > 0) deps.onUpdated?.(job.updated)
    } catch (error) {
      job.status = 'failed'
      job.error = errorMessage(error)
      job.finishedAt = Date.now()
      persist(job)
    }
  }

  return {
    rootsView,

    async browse(query: { root?: unknown; path?: unknown } = {}) {
      const mapping = selectMapping(query.root)
      const relative = normalizeRelative(query.path, { allowRoot: true })
      const directory = await ensureInsideRoot(mapping.localDir, relative, 'dir')
      let entries
      try { entries = await fs.readdir(directory, { withFileTypes: true }) } catch { throw new MusicScraperError(404, '目录不存在，请刷新后重试') }
      const directories: { path: string; name: string; audioCount: number }[] = []
      const files: { path: string; name: string; size: number; format: string; writable: boolean }[] = []
      for (const entry of entries) {
        if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue
        const child = relative ? `${relative}/${entry.name}` : entry.name
        if (entry.isDirectory()) {
          const full = path.join(directory, entry.name)
          const audioCount = await countAudioFiles(full, maxFiles)
          directories.push({ path: child, name: entry.name, audioCount })
        } else if (entry.isFile() && isAudioFileName(entry.name)) {
          let size = 0
          try { size = (await fs.lstat(path.join(directory, entry.name))).size } catch { /* ignore unreadable entry */ }
          files.push({
            path: child,
            name: entry.name,
            size,
            format: formatOf(entry.name),
            writable: WRITABLE_EXTENSIONS.has(path.posix.extname(entry.name).toLowerCase()),
          })
        }
      }
      directories.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true }))
      files.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true }))
      return {
        roots: rootsView(),
        root: mapping.remoteDir,
        path: relative,
        parent: relative ? (relative.includes('/') ? relative.slice(0, relative.lastIndexOf('/')) : '') : null,
        directories,
        files,
        audioCount: await countAudioFiles(directory, maxFiles),
      }
    },

    async fileInfo(query: { root?: unknown; path?: unknown } = {}): Promise<LocalTrackMetadata> {
      const selected = await resolveFileQuery(query)
      try {
        return await deps.localTracks.readByPath({ path: selected.remotePath })
      } catch (error) {
        if (error instanceof MusicScraperError) throw error
        const status = typeof (error as { statusCode?: unknown }).statusCode === 'number'
          ? (error as { statusCode: number }).statusCode : 500
        throw new MusicScraperError(status, errorMessage(error))
      }
    },

    async fileCover(query: { root?: unknown; path?: unknown } = {}) {
      const selected = await resolveFileQuery(query)
      try {
        return await deps.localTracks.readCoverByPath({ path: selected.remotePath })
      } catch (error) {
        if (error instanceof MusicScraperError) throw error
        const status = typeof (error as { statusCode?: unknown }).statusCode === 'number'
          ? (error as { statusCode: number }).statusCode : 500
        throw new MusicScraperError(status, errorMessage(error))
      }
    },

    async updateFile(body: unknown): Promise<LocalTrackMetadata & { artworkWritten?: true }> {
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new MusicScraperError(400, '歌曲信息修改请求无效')
      }
      const input = body as Record<string, unknown>
      const selected = await resolveFileQuery({ root: input.root, path: input.path })
      const patch: Record<string, unknown> = {}
      for (const key of ['fingerprint', 'tags', 'cover']) {
        if (Object.hasOwn(input, key)) patch[key] = input[key]
      }
      if (Object.keys(patch).length === 0) throw new MusicScraperError(400, '没有需要保存的修改')
      try {
        const updated = await deps.localTracks.updateByPath({ ...patch, path: selected.remotePath })
        deps.onUpdated?.(1)
        return updated
      } catch (error) {
        if (error instanceof MusicScraperError) throw error
        const status = typeof (error as { statusCode?: unknown }).statusCode === 'number'
          ? (error as { statusCode: number }).statusCode : 500
        throw new MusicScraperError(status, errorMessage(error))
      }
    },

    createJob(body: unknown): ScraperJobView {
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new MusicScraperError(400, '刮削请求无效')
      const input = body as Record<string, unknown>
      const mapping = selectMapping(input.root)
      const rawFiles = input.files === undefined ? [] : input.files
      const rawDirectories = input.directories === undefined ? [] : input.directories
      if (!Array.isArray(rawFiles) || !Array.isArray(rawDirectories)) throw new MusicScraperError(400, '文件和目录列表格式无效')
      if (rawFiles.length + rawDirectories.length === 0) throw new MusicScraperError(400, '请先选择目录或歌曲文件')
      if (rawFiles.length + rawDirectories.length > MAX_SELECTION_ENTRIES) throw new MusicScraperError(400, '一次选择的条目过多，请缩小范围')
      const files = rawFiles.map(value => {
        const relative = normalizeRelative(value)
        if (!isAudioFileName(relative)) throw new MusicScraperError(400, '只能选择音频文件')
        return relative
      })
      const directories = rawDirectories.map(value => normalizeRelative(value, { allowRoot: true }))
      let fields = normalizeFields(input.fields)
      const customTags = normalizeCustomTags(input.customTags)
      if (customTags && !fields.includes('tags')) fields = normalizeFields([...fields, 'tags'])
      const job: InternalJob = {
        id: randomUUID(),
        status: 'running',
        root: mapping.remoteDir,
        fields,
        total: files.length,
        completed: 0,
        updated: 0,
        skipped: 0,
        failed: 0,
        results: [],
        createdAt: Date.now(),
        ...(customTags ? { customTags } : {}),
      }
      pruneJobs()
      jobs.set(job.id, job)
      persist(job)
      void runJob(job, mapping, files, directories)
      return jobView(job)
    },

    getJob(id: unknown): ScraperJobView | undefined {
      if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/u.test(id)) throw new MusicScraperError(400, '任务 ID 无效')
      const job = jobs.get(id)
      if (job) return jobView(job)
      return deps.jobStore?.get(id)
    },

    listJobs(limit = 100): ScraperJobView[] {
      const max = Math.max(1, Math.min(200, limit))
      if (deps.jobStore) return deps.jobStore.list(max)
      return [...jobs.values()]
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, max)
        .map(jobView)
    },
  }
}
