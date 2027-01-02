import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync, constants, fchmodSync, fchownSync, fstatSync, fsyncSync,
  ftruncateSync, lstatSync, openSync, readSync, renameSync, unlinkSync, writeSync, type BigIntStats,
} from 'node:fs'
import path from 'node:path'
import sharp from 'sharp'
import NodeID3 from 'node-id3'
import type { LocalTrackIndex } from '../db/local-track-index.js'

const TAG_KEYS = {
  title: 'title', artist: 'artist', album: 'album', albumArtist: 'album_artist',
  genre: 'genre', tags: 'tags', date: 'date', trackNumber: 'track', discNumber: 'disc',
  composer: 'composer', comment: 'comment', lyrics: 'lyrics',
  isrc: 'isrc', lyricist: 'lyricist', language: 'language', copyright: 'copyright',
  publisher: 'publisher', bpm: 'bpm', compilation: 'compilation', trackTotal: 'tracktotal', discTotal: 'disctotal',
} as const
const FIELD_NAMES = Object.keys(TAG_KEYS) as TagField[]
type TagField = keyof typeof TAG_KEYS
type NumericField = 'trackNumber' | 'discNumber' | 'trackTotal' | 'discTotal' | 'bpm' | 'compilation'
const NUMERIC_FIELDS = new Set<TagField>(['trackNumber', 'discNumber', 'trackTotal', 'discTotal', 'bpm', 'compilation'])
type TagValues = { [K in TagField]: (K extends NumericField ? number : string) | null }
const AUDIO_PROPERTIES = ['duration', 'bitRate', 'sampleRate', 'channels', 'bitDepth'] as const
const READABLE_FIELDS = [...FIELD_NAMES, 'fileName', 'size', 'format', ...AUDIO_PROPERTIES]
const PAIRS = [['trackNumber', 'trackTotal'], ['discNumber', 'discTotal']] as const
const NUMBER_PAIRS = new Set<TagField>(PAIRS.flat())
const writableFields = (format?: WriteFormat) => format ? FIELD_NAMES : []
type Tags = Partial<TagValues>
type TagMap = Record<string, string>
type WriteFormat = 'mp3' | 'flac'
type Mapping = { remoteDir: string; localDir: string }
type MappingSnapshot = { mappings: readonly Mapping[]; revision?: string }
type MediaTool = 'ffprobe' | 'ffmpeg'
type MediaRunner = (tool: MediaTool, args: string[], fds: number[]) => Promise<string>

interface ProbeStream {
  codec_type?: string
  codec_name?: string
  sample_rate?: string
  channels?: number
  bit_rate?: string
  bits_per_raw_sample?: string
  bits_per_sample?: number
  width?: number
  height?: number
  extradata_hash?: string
  tags?: TagMap
  disposition?: { attached_pic?: number } & Record<string, number>
}
interface ProbeResult {
  streams?: ProbeStream[]
  chapters?: { start_time?: string; end_time?: string; tags?: TagMap }[]
  format?: { format_name?: string; duration?: string; bit_rate?: string; tags?: TagMap }
}

export interface LocalTrackMetadata extends TagValues {
  /** Only returned for lookups by Navidrome song ID. */
  id?: string
  path: string
  localDisplayPath: string
  fileName: string
  size: number
  format: string | null
  duration: number | null
  bitRate: number | null
  sampleRate: number | null
  channels: number | null
  bitDepth: number | null
  editable: boolean
  fingerprint: string
  hasArtwork: boolean
  capabilities: ReturnType<typeof trackCapabilities>
}

const DIAGNOSTICS = {
  tool_missing: '未找到媒体工具。',
  tool_start_failed: '无法启动媒体工具。',
  descriptor_unavailable: '媒体工具无法打开已验证的文件描述符。',
  unsupported_format: '该音频容器格式不在支持列表中。',
  invalid_media: '无法识别音频容器，或文件已损坏。',
  probe_timeout: '元数据探测超时。',
  probe_output_too_large: '元数据探测结果超过大小限制。',
  probe_invalid_response: '媒体工具返回的元数据格式无效。',
  no_audio_stream: '未检测到音频流。',
  tool_failed: '媒体工具未能完成探测。',
  stream_verification_failed: '无法校验需要保留的媒体数据。',
} as const
export type LocalTrackDiagnostic = keyof typeof DIAGNOSTICS

export class LocalTrackError extends Error {
  constructor(readonly statusCode: number, readonly code: string, message: string, readonly diagnostic?: LocalTrackDiagnostic) {
    super(diagnostic ? `${message}${DIAGNOSTICS[diagnostic]}` : message)
  }
}

function error(code: 'invalid' | 'cover' | 'coverUnavailable' | 'unmapped' | 'notFound' | 'path' | 'conflict' | 'uneditable' | 'busy' | 'toolUnavailable' | 'probe' | 'remux' | 'preserve' | 'io', diagnostic?: LocalTrackDiagnostic): LocalTrackError {
  const errors = {
    invalid: [400, 'invalid_metadata', '元数据请求无效，或包含不可编辑字段。'],
    cover: [400, 'invalid_cover', '封面须为有效的 JPEG 或 PNG，大小不超过 5 MiB，边长不超过 4096 像素。'],
    coverUnavailable: [404, 'cover_unavailable', '没有可安全预览的内嵌封面。'],
    unmapped: [409, 'library_not_mapped', '尚未配置本地曲库目录映射，请先在设置中配置。'],
    notFound: [404, 'track_not_found', 'Navidrome 未返回这首歌。'],
    path: [404, 'local_track_unavailable', '无法安全定位本地音频，请检查曲库目录映射和文件。'],
    conflict: [409, 'file_changed', '文件、曲库配置或连接已变化，请重新读取元数据后重试。'],
    uneditable: [415, 'format_not_editable', '仅支持安全编辑单链接的 MP3、FLAC 文件。'],
    busy: [503, 'media_busy', '音频元数据服务繁忙，请稍后重试。'],
    toolUnavailable: [503, 'media_tool_unavailable', '本地元数据功能需要 FFmpeg 和 ffprobe。'],
    probe: [422, 'probe_failed', '无法读取此音频文件的元数据。'],
    remux: [422, 'remux_failed', '无法生成仅修改标签的音频文件，未修改原件。'],
    preserve: [422, 'metadata_not_preserved', '无法确认所有未选标签和媒体流均被保留，未修改原件。'],
    io: [500, 'local_track_io', '本地音频文件操作失败，请检查文件和目录权限。'],
  } as const
  const [status, key, message] = errors[code]
  return new LocalTrackError(status, key, message, diagnostic)
}

// Navidrome paths use slash separators; do not reinterpret case, backslashes,
// URLs, escape sequences or traversal. Match the prefix by components.
function segments(value: string): { absolute: boolean; parts: string[] } | null {
  if (typeof value !== 'string' || !value || value.length > 4096 || /[\\\u0000-\u001f\u007f]/u.test(value)) return null
  const absolute = value.startsWith('/')
  const parts = value.split('/').filter(Boolean)
  if (!absolute && parts[0] === '.') parts.shift()
  if (parts.some(part => part === '.' || part === '..' || part.includes(':'))) return null
  return { absolute, parts }
}

function matchesPrefix(prefix: NonNullable<ReturnType<typeof segments>>, song: NonNullable<ReturnType<typeof segments>>): boolean {
  return prefix.absolute === song.absolute && prefix.parts.every((part, index) => part === song.parts[index])
}

export function mappedTrackPath(remoteDir: string, songPath: string): string | null {
  const prefix = segments(remoteDir)
  const song = segments(songPath)
  if (!prefix || !song || songPath.endsWith('/') || !matchesPrefix(prefix, song)) return null
  return song.parts.slice(prefix.parts.length).join('/') || null
}

function selectMapping(mappings: readonly Mapping[], songPath: string) {
  const song = segments(songPath)
  if (!song || songPath.endsWith('/')) throw error('path')
  const remotePrefixes = new Set<string>()
  const localRoots = new Set<string>()
  let best: { root: string; depth: number } | undefined
  for (const { remoteDir, localDir } of mappings) {
    const prefix = segments(remoteDir)
    if (!prefix || !path.isAbsolute(localDir)) throw error('path')
    const remote = `${prefix.absolute ? '/' : ''}${prefix.parts.join('/')}`
    const root = path.resolve(localDir)
    if (remotePrefixes.has(remote) || localRoots.has(root)) throw error('path')
    remotePrefixes.add(remote)
    localRoots.add(root)
    if (matchesPrefix(prefix, song) && (!best || prefix.parts.length > best.depth)) {
      best = { root, depth: prefix.parts.length }
    }
  }
  // A path equal to the best prefix identifies a directory, not a file. Never
  // try a broader mapping, even if a same-named file exists there.
  if (!best || best.depth === song.parts.length) throw error('path')
  return { root: best.root, relative: song.parts.slice(best.depth).join('/') }
}

function row(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function parseClientPath(value: unknown): string {
  if (typeof value !== 'string' || !segments(value)?.parts.length || !value.trim() || value.endsWith('/')) throw error('invalid')
  return value
}

const MAX_COVER_BYTES = 5 * 1024 * 1024
export const MAX_COVER_BASE64_LENGTH = 4 * Math.ceil(MAX_COVER_BYTES / 3)
const MAX_COVER_DIMENSION = 4096
// Preview inputs may exceed the response/PATCH limits, but never reach the
// decoder unbounded. The response and write limits are intentionally unchanged.
const MAX_PREVIEW_SOURCE_BYTES = 16 * 1024 * 1024
const MAX_PREVIEW_SOURCE_DIMENSION = 8192
const MAX_PREVIEW_SOURCE_PIXELS = 32 * 1024 * 1024
const PREVIEW_DIMENSION = 1600
const COVER_MIME_TYPES = ['image/jpeg', 'image/png'] as const
const PREVIEW_SOURCE_FORMATS = { mjpeg: 'jpeg', png: 'png', gif: 'gif', webp: 'webp' } as const
type CoverPreviewStream = { index: number; format: (typeof PREVIEW_SOURCE_FORMATS)[keyof typeof PREVIEW_SOURCE_FORMATS] }
type CoverResponse = { mimeType: typeof COVER_MIME_TYPES[number]; bytes: Buffer }
function trackCapabilities(format: string | null, writable?: WriteFormat) {
  return {
    readableFields: READABLE_FIELDS,
    writableFields: writableFields(writable),
    cover: {
      read: format === 'mp3' || format === 'flac', write: !!writable,
      mimeTypes: COVER_MIME_TYPES, maxBytes: MAX_COVER_BYTES, maxDimension: MAX_COVER_DIMENSION,
    },
  }
}
export function localTrackCapabilities() {
  return { formats: { mp3: trackCapabilities('mp3', 'mp3'), flac: trackCapabilities('flac', 'flac'), other: trackCapabilities(null) } }
}
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
type Cover = { format: 'jpeg' | 'png'; bytes: Buffer }
type TrackPatch = { fingerprint: string; tags: Tags; cover?: Cover }

function parseCover(value: unknown): Cover {
  if (!row(value) || Object.keys(value).some(key => key !== 'mimeType' && key !== 'base64')
    || (value.mimeType !== 'image/jpeg' && value.mimeType !== 'image/png')
    || typeof value.base64 !== 'string' || !value.base64.length || value.base64.length > MAX_COVER_BASE64_LENGTH
    || value.base64.length % 4 !== 0) throw error('cover')
  const bytes = Buffer.from(value.base64, 'base64')
  if (!bytes.length || bytes.length > MAX_COVER_BYTES || bytes.toString('base64') !== value.base64) throw error('cover')
  const format = value.mimeType === 'image/jpeg' ? 'jpeg' : 'png'
  if (format === 'png' ? !bytes.subarray(0, 8).equals(PNG_SIGNATURE)
    : bytes[0] !== 255 || bytes[1] !== 216 || bytes[2] !== 255) throw error('cover')
  return { format, bytes }
}

function parsePatch(body: unknown): TrackPatch {
  if (!row(body) || Object.keys(body).some(key => key !== 'fingerprint' && key !== 'tags' && key !== 'cover')
    || typeof body.fingerprint !== 'string' || !/^[a-f0-9]{64}$/u.test(body.fingerprint)) throw error('invalid')
  const cover = Object.hasOwn(body, 'cover') ? parseCover(body.cover) : undefined
  const entries = row(body.tags) ? Object.entries(body.tags) : cover && !Object.hasOwn(body, 'tags') ? [] : null
  const values: [string, string | number | null][] = []
  if (!entries || (!entries.length && !cover) || entries.length > FIELD_NAMES.length) throw error('invalid')
  for (const [key, value] of entries) {
    if (!Object.hasOwn(TAG_KEYS, key)) throw error('invalid')
    if (value === null || value === '') {
      values.push([key, null]) // explicit removal; omitted fields stay unchanged
    } else if (NUMERIC_FIELDS.has(key as TagField)) {
      const number = typeof value === 'string' && /^\d{1,4}$/u.test(value) ? Number(value) : value
      if (typeof number !== 'number' || !Number.isInteger(number)
        || (key === 'compilation' ? number !== 0 && number !== 1 : number < 1 || number > 9999)) throw error('invalid')
      values.push([key, number])
    } else {
      if (typeof value !== 'string' || !value.trim() || value.length > (key === 'lyrics' ? 32_768 : key === 'tags' ? 4096 : 2048)
        || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)) throw error('invalid')
      values.push([key, value])
    }
  }
  return { fingerprint: body.fingerprint, tags: Object.fromEntries(values) as Tags, cover }
}

const AUDIO_FORMATS = 'mp3,flac,mov,ogg,wav,aac,ape,aiff,asf,wv,tta,dsf'
const INPUT_OPTIONS = ['-protocol_whitelist', 'file', '-format_whitelist', AUDIO_FORMATS]
const FD_ROOT = process.platform === 'linux' ? '/proc/self/fd' : '/dev/fd'
const FD_INPUT = `file:${FD_ROOT}/3`
const FD_OUTPUT = `file:${FD_ROOT}/4`
const FD_COVER = `file:${FD_ROOT}/5`
const stageFlags = constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | constants.O_NOFOLLOW
const CACHE_SIZE = 128
const CACHE_TTL_MS = 5 * 60_000
const MAX_MEDIA_JOBS = 4
const MAX_PROBE_OUTPUT_BYTES = 4 * 1024 * 1024
const MAX_CACHED_PROBE_CHARS = 128 * 1024
const MAX_PROBE_STDERR_BYTES = 8 * 1024
let mediaJobs = 0

async function validateCover(cover: Cover): Promise<{ width: number; height: number }> {
  if (mediaJobs >= MAX_MEDIA_JOBS) throw error('busy')
  mediaJobs++
  try {
    const image = sharp(cover.bytes, { failOn: 'warning', limitInputPixels: MAX_COVER_DIMENSION ** 2 })
    const { format, width, height, pages } = await image.metadata()
    if (format !== cover.format || !width || !height || width > MAX_COVER_DIMENSION || height > MAX_COVER_DIMENSION
      || (pages ?? 1) !== 1) throw error('cover')
    await image.stats() // Force decoding; a matching header alone does not validate image data.
    return { width, height }
  } catch {
    throw error('cover')
  } finally {
    mediaJobs--
  }
}

async function makeCoverPreview(stream: CoverPreviewStream, bytes: Buffer): Promise<CoverResponse> {
  if (mediaJobs >= MAX_MEDIA_JOBS) throw error('busy')
  mediaJobs++
  try {
    const image = sharp(bytes, { failOn: 'warning', limitInputPixels: MAX_PREVIEW_SOURCE_PIXELS, pages: 1 })
    const { format, width, height, pageHeight, pages, hasAlpha } = await image.metadata()
    const frameHeight = pageHeight ?? height
    if (format !== stream.format || !width || !frameHeight || width > MAX_PREVIEW_SOURCE_DIMENSION
      || frameHeight > MAX_PREVIEW_SOURCE_DIMENSION || width * frameHeight > MAX_PREVIEW_SOURCE_PIXELS) throw error('coverUnavailable')
    if ((format === 'jpeg' || format === 'png') && (pages ?? 1) === 1 && bytes.length <= MAX_COVER_BYTES
      && width <= MAX_COVER_DIMENSION && frameHeight <= MAX_COVER_DIMENSION) {
      await image.stats() // A parseable header alone does not prove the bytes can be decoded.
      return { mimeType: format === 'jpeg' ? 'image/jpeg' : 'image/png', bytes }
    }
    // Only the first frame is used for a preview. Indexed PNG bounds the size
    // for transparent art; JPEG keeps opaque photos compact.
    const preview = image.rotate().resize(PREVIEW_DIMENSION, PREVIEW_DIMENSION, { fit: 'inside', withoutEnlargement: true })
    const output = await (hasAlpha ? preview.png({ palette: true }) : preview.jpeg({ quality: 85 })).toBuffer()
    if (!output.length || output.length > MAX_COVER_BYTES) throw error('coverUnavailable')
    return { mimeType: hasAlpha ? 'image/png' : 'image/jpeg', bytes: output }
  } catch {
    throw error('coverUnavailable')
  } finally {
    mediaJobs--
  }
}

function classifyProbeFailure(stderr: string): LocalTrackDiagnostic {
  // Only finite categories cross the boundary. Raw stderr (including tag
  // names, paths or URLs supplied by malformed media) is never returned/logged.
  if (stderr.includes('Format not on whitelist')) return 'unsupported_format'
  if (stderr.split('\n').some(line => line.startsWith(`${FD_INPUT}: `)
    && /: (Permission denied|No such file or directory|Bad file descriptor|Operation not permitted)\s*$/u.test(line))) return 'descriptor_unavailable'
  if (/Invalid data found when processing input|Invalid frame size|Failed to read frame size|Could not find codec parameters|moov atom not found/u.test(stderr)) return 'invalid_media'
  return 'tool_failed'
}

async function runMediaBytes(tool: MediaTool, args: string[], fds: number[], limit = 2 * 1024 * 1024, extractingCover = false): Promise<Buffer> {
  if (mediaJobs >= MAX_MEDIA_JOBS) throw error('busy')
  mediaJobs++
  try {
    return await new Promise((resolve, reject) => {
      const probing = tool === 'ffprobe'
      const child = spawn(tool, args, { stdio: ['ignore', 'pipe', probing ? 'pipe' : 'ignore', ...fds], windowsHide: true })
      const stdout: Buffer[] = []
      const stderr: Buffer[] = []
      let size = 0
      let stderrSize = 0
      let stopped: 'probe_timeout' | 'probe_output_too_large' | undefined
      function stop(reason: NonNullable<typeof stopped>) {
        if (!stopped) {
          stopped = reason
          child.kill('SIGKILL')
        }
      }
      const timer = setTimeout(() => stop('probe_timeout'), probing || extractingCover ? 12_000 : 60_000)
      child.stdout!.on('data', (chunk: Buffer) => {
        if (stopped) return
        size += chunk.byteLength
        if (size > limit) stop('probe_output_too_large')
        else stdout.push(chunk)
      })
      child.stderr?.on('data', (chunk: Buffer) => {
        const remaining = MAX_PROBE_STDERR_BYTES - stderrSize
        if (remaining <= 0) return
        const prefix = Buffer.from(chunk.subarray(0, remaining))
        stderr.push(prefix)
        stderrSize += prefix.byteLength
      })
      let startupFailure: 'tool_missing' | 'tool_start_failed' | undefined
      child.on('error', (err: NodeJS.ErrnoException) => { startupFailure = err.code === 'ENOENT' ? 'tool_missing' : 'tool_start_failed' })
      child.on('close', code => {
        clearTimeout(timer)
        if (startupFailure) reject(error('toolUnavailable', startupFailure))
        else if (!stopped && code === 0) resolve(Buffer.concat(stdout, size))
        else if (probing) reject(error('probe', stopped ?? classifyProbeFailure(Buffer.concat(stderr, stderrSize).toString('utf8'))))
        else reject(error(extractingCover ? 'coverUnavailable' : 'remux'))
      })
    })
  } finally {
    mediaJobs--
  }
}

export async function runLocalMedia(tool: MediaTool, args: string[], fds: number[]): Promise<string> {
  return (await runMediaBytes(tool, args, fds, tool === 'ffprobe' ? MAX_PROBE_OUTPUT_BYTES : undefined)).toString('utf8')
}

const identify = (stat: BigIntStats): string => `${stat.dev}:${stat.ino}`
const statKey = (stat: BigIntStats): string => [identify(stat), stat.size, stat.mode, stat.uid, stat.gid, stat.nlink, stat.mtimeNs, stat.ctimeNs].join(':')
const fingerprintOf = (file: string, stat: BigIntStats, mappingKey: string): string => createHash('sha256')
  .update(`${file}\0${statKey(stat)}\0${mappingKey}`).digest('hex')
// Indexed summaries contain only media properties: mapping and connection revisions
// are still checked separately and remain part of the externally issued write token.
const indexKey = (file: string): string => createHash('sha256').update(file).digest('hex')
const indexFingerprint = (track: OpenTrack): string => fingerprintOf(track.visiblePath, track.stat, 'local-track-index')
const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
const dirFlags = readFlags | constants.O_DIRECTORY

function inspectPath(root: string, relative: string): { file: BigIntStats; directory: BigIntStats } {
  // Root is checked separately against the data-dir policy by the production route.
  const parts = relative.split('/')
  let target = root
  let directory = lstatSync(target, { bigint: true })
  for (const component of parts.slice(0, -1)) {
    if (!directory.isDirectory()) throw error('path')
    target = path.join(target, component)
    directory = lstatSync(target, { bigint: true })
  }
  if (!directory.isDirectory()) throw error('path')
  const file = lstatSync(path.join(target, parts[parts.length - 1]), { bigint: true })
  if (!file.isFile()) throw error('path')
  return { file, directory }
}

interface OpenTrack {
  visiblePath: string
  parentPath: string
  directoryFd: number
  sourceFd: number
  stat: BigIntStats
}

function openTrack(root: string, relative: string): OpenTrack {
  const visiblePath = path.join(root, relative)
  let directoryFd: number | undefined
  let sourceFd: number | undefined
  try {
    const inspected = inspectPath(root, relative)
    directoryFd = openSync(path.dirname(visiblePath), dirFlags)
    if (identify(fstatSync(directoryFd, { bigint: true })) !== identify(inspected.directory)) throw error('path')
    const parentPath = process.platform === 'linux' ? `${FD_ROOT}/${directoryFd}` : path.dirname(visiblePath)
    sourceFd = openSync(path.join(parentPath, path.basename(visiblePath)), readFlags)
    const stat = fstatSync(sourceFd, { bigint: true })
    if (!stat.isFile() || statKey(stat) !== statKey(inspected.file)) throw error('path')
    return { visiblePath, parentPath, directoryFd, sourceFd, stat }
  } catch {
    if (sourceFd !== undefined) closeSync(sourceFd)
    if (directoryFd !== undefined) closeSync(directoryFd)
    throw error('path')
  }
}

function verifyTrack(root: string, relative: string, track: OpenTrack): void {
  try {
    const { file, directory } = inspectPath(root, relative)
    if (identify(directory) !== identify(fstatSync(track.directoryFd, { bigint: true }))
      || statKey(file) !== statKey(track.stat) || statKey(fstatSync(track.sourceFd, { bigint: true })) !== statKey(track.stat)) throw error('conflict')
  } catch {
    throw error('conflict')
  }
}

const lowerTags = (tags: TagMap | undefined): TagMap => Object.fromEntries(Object.entries(tags ?? {}).map(([key, value]) => [key.toLowerCase(), value]))
const TAG_ALIASES: Partial<Record<TagField, string[]>> = {
  albumArtist: ['albumartist', 'album artist'], date: ['year'],
  tags: ['tag', 'keywords'],
  trackNumber: ['tracknumber'], discNumber: ['discnumber'], trackTotal: ['totaltracks'], discTotal: ['totaldiscs'],
  isrc: ['tsrc'], lyricist: ['text'], language: ['tlan'], copyright: ['tcop'], publisher: ['tpub'],
  lyrics: ['unsyncedlyrics', 'unsynced lyrics', 'unsynced_lyrics'],
  bpm: ['tbpm'], compilation: ['tcmp'],
}
// The MP3 muxer recognizes ID3 frame names. FLAC uses plain Vorbis comment keys.
const MP3_NATIVE_KEYS: Partial<Record<TagField, string>> = {
  isrc: 'TSRC', lyricist: 'TEXT', language: 'TLAN', publisher: 'TPUB', bpm: 'TBPM', compilation: 'TCMP',
}
function aliases(field: TagField, source?: TagMap, format?: string | null): string[] {
  // FFprobe exposes real ID3 USLT as lyrics-<language> or
  // lyrics-<description>-<language>, not necessarily as bare `lyrics`.
  // Keep the matching scoped to MP3 and don't reinterpret SYLT or lyricist.
  const available = field === 'lyrics' && format === 'mp3' && source ? Object.keys(source) : []
  const uslt = available.filter(key => /^lyrics-(?:.+-)?[a-z]{3}$/su.test(key))
  const bareLength = 'lyrics-eng'.length
  return [TAG_KEYS[field], ...uslt.filter(key => key.length === bareLength), ...uslt.filter(key => key.length > bareLength), ...TAG_ALIASES[field] ?? []]
}
const tagValue = (source: TagMap, field: TagField, format?: string | null): string | null =>
  aliases(field, source, format).map(key => source[key]).find(value => typeof value === 'string' && value !== '') ?? null

function asPositive(value: unknown): number | null {
  const parsed = typeof value === 'string' && value.trim() ? Number(value) : value
  return typeof parsed === 'number' && Number.isFinite(parsed) && parsed > 0 ? parsed : null
}

function summarize(probe: ProbeResult) {
  const audio = probe.streams?.find(stream => stream.codec_type === 'audio')
  if (!probe.format || !audio) throw error('probe', 'no_audio_stream')
  const format = probe.format.format_name?.split(',')[0] ?? null
  const sourceTags = { ...lowerTags(audio.tags), ...lowerTags(probe.format.tags) }
  const tagEntries = FIELD_NAMES.map(field => {
    const value = tagValue(sourceTags, field, format)
    const pair = PAIRS.find(([, total]) => total === field)
    if (pair) return [field, asPositive(value ?? tagValue(sourceTags, pair[0])?.split('/')[1])]
    if (field === 'compilation') {
      const flag = value?.trim().toLowerCase()
      return [field, flag === '1' || flag === 'true' || flag === 'yes' ? 1 : flag === '0' || flag === 'false' || flag === 'no' ? 0 : null]
    }
    return [field, NUMERIC_FIELDS.has(field) ? asPositive(value?.split('/')[0]) : value]
  })
  const bitRate = asPositive(audio.bit_rate) ?? asPositive(probe.format.bit_rate)
  return {
    ...Object.fromEntries(tagEntries) as TagValues,
    format: probe.format.format_name?.split(',')[0] ?? null,
    duration: asPositive(probe.format.duration),
    bitRate: bitRate === null ? null : Math.round(bitRate / 1000),
    sampleRate: asPositive(audio.sample_rate),
    channels: asPositive(audio.channels),
    bitDepth: asPositive(audio.bits_per_raw_sample) ?? asPositive(audio.bits_per_sample),
    hasArtwork: probe.streams?.some(isArtwork) ?? false,
    coverPreviewStream: coverForRead(probe),
  }
}

type Summary = ReturnType<typeof summarize>

function asIndexSummary(value: unknown): Summary | undefined {
  if (!row(value) || typeof value.hasArtwork !== 'boolean' || !(value.format === null || typeof value.format === 'string')) return
  for (const field of [...FIELD_NAMES, ...AUDIO_PROPERTIES]) {
    const item = value[field]
    if (item === null) continue
    const numeric = !Object.hasOwn(TAG_KEYS, field) || NUMERIC_FIELDS.has(field as TagField)
    if (numeric ? typeof item !== 'number' || !Number.isFinite(item) : typeof item !== 'string') return
  }
  // Old summaries with `coverStream` filtered these formats/sizes out. Reprobe
  // rather than letting an old entry hide artwork after an upgrade.
  const cover = value.coverPreviewStream
  if (cover !== null && (!row(cover) || typeof cover.index !== 'number' || !Number.isSafeInteger(cover.index) || cover.index < 0
    || !Object.values(PREVIEW_SOURCE_FORMATS).some(format => format === cover.format))) return
  // Pick only schema fields instead of spreading arbitrary persisted properties.
  return Object.fromEntries([...FIELD_NAMES, ...AUDIO_PROPERTIES, 'format', 'hasArtwork', 'coverPreviewStream']
    .map(key => [key, value[key]])) as Summary
}

function writableType(file: string, parsed: Pick<Summary, 'format'>, stat: BigIntStats): WriteFormat | undefined {
  const ext = path.extname(file).toLowerCase()
  if (stat.nlink === 1n && (stat.mode & 0o7000n) === 0n
    && ((ext === '.mp3' && parsed.format === 'mp3') || (ext === '.flac' && parsed.format === 'flac'))) return parsed.format
}

// A few metadata classes are not visible in ffprobe's tag dictionary. Treat
// those as opaque and fail closed on round-trips that cannot preserve them.
const MAX_NATIVE_TAG_BYTES = 8 * 1024 * 1024
function readExact(fd: number, length: number, offset: number): Buffer {
  const buf = Buffer.allocUnsafe(length)
  let read = 0
  while (read < length) {
    const bytes = readSync(fd, buf, read, length - read, offset + read)
    if (!bytes) throw error('preserve')
    read += bytes
  }
  return buf
}

function synchsafe(buf: Buffer, offset: number): number {
  let value = 0
  for (const byte of buf.subarray(offset, offset + 4)) {
    if (byte > 127) throw error('preserve')
    value = (value << 7) | byte
  }
  return value
}

function mp3Native(fd: number, tags: Tags): { version: number; opaque: string[]; pictures: number } {
  const size = Number(fstatSync(fd, { bigint: true }).size)
  if ((size >= 128 && readExact(fd, 3, size - 128).toString() === 'TAG')
    || (size >= 32 && readExact(fd, 8, size - 32).toString() === 'APETAGEX')) throw error('preserve')
  const header = readExact(fd, 10, 0)
  if (header.subarray(0, 3).toString() !== 'ID3') return { version: 4, opaque: [], pictures: 0 }
  const version = header[3]
  if ((version !== 3 && version !== 4) || header[5] !== 0) throw error('preserve')
  const length = synchsafe(header, 6)
  if (length > MAX_NATIVE_TAG_BYTES || length + 10 > size) throw error('preserve')
  const payload = readExact(fd, length, 10)
  const opaque: string[] = []
  let pictures = 0
  const singleText = new Set<string>()
  for (let offset = 0; offset < length && payload[offset];) {
    const id = payload.subarray(offset, offset + 4).toString('ascii')
    if (offset + 10 > length || !/^[A-Z0-9]{4}$/u.test(id)) throw error('preserve')
    const frameLength = version === 3 ? payload.readUInt32BE(offset + 4) : synchsafe(payload, offset + 4)
    const end = offset + 10 + frameLength
    if (!frameLength || end > length || payload.readUInt16BE(offset + 8)) throw error('preserve')
    if (id === 'APIC') pictures++
    if (id.startsWith('T') && id !== 'TXXX') {
      if (singleText.has(id)) throw error('preserve')
      singleText.add(id)
    } else if (id !== 'TXXX' && id !== 'APIC' && !(id === 'COMM' && Object.hasOwn(tags, 'comment'))
      && !(id === 'USLT' && Object.hasOwn(tags, 'lyrics'))) {
      opaque.push(`${id}:${createHash('sha256').update(payload.subarray(offset + 10, end)).digest('hex')}`)
    }
    offset = end
  }
  return { version, opaque: opaque.sort(), pictures }
}

function checkFlacBlocks(fd: number): number {
  if (readExact(fd, 4, 0).toString() !== 'fLaC') throw error('preserve')
  let offset = 4
  let pictures = 0
  let seenComments = false
  while (offset < MAX_NATIVE_TAG_BYTES) {
    const header = readExact(fd, 4, offset)
    const type = header[0] & 0x7f
    const length = header.readUIntBE(1, 3)
    offset += 4
    if (offset + length > MAX_NATIVE_TAG_BYTES || ![0, 1, 3, 4, 6].includes(type)) throw error('preserve')
    if (type === 4) {
      if (seenComments || length < 8) throw error('preserve')
      seenComments = true
      const comments = readExact(fd, length, offset)
      let cursor = 4 + comments.readUInt32LE(0)
      if (cursor + 4 > length) throw error('preserve')
      const count = comments.readUInt32LE(cursor)
      const keys = new Set<string>()
      cursor += 4
      for (let i = 0; i < count; i++) {
        if (cursor + 4 > length) throw error('preserve')
        const size = comments.readUInt32LE(cursor)
        cursor += 4
        if (cursor + size > length) throw error('preserve')
        const tag = comments.toString('utf8', cursor, cursor + size)
        const separator = tag.indexOf('=')
        const key = tag.slice(0, separator).toLowerCase()
        // FFmpeg's tag dictionary can flatten repeated values.
        if (separator < 1 || keys.has(key)) throw error('preserve')
        keys.add(key)
        cursor += size
      }
    }
    if (type === 6) pictures++
    if (header[0] & 0x80) return pictures
    offset += length
  }
  throw error('preserve')
}

function tagsForWrite(probe: ProbeResult, tags: Tags, format: WriteFormat): Map<string, string> {
  const existing = lowerTags(probe.format?.tags)
  const result = new Map<string, string>()
  function assign(field: TagField, value: string, key: string = TAG_KEYS[field]) {
    for (const alias of aliases(field, existing, format)) {
      if (alias !== key.toLowerCase() && Object.hasOwn(existing, alias)) {
        if (/[=\u0000-\u001f\u007f]/u.test(alias)) throw error('preserve')
        result.set(alias, '')
      }
    }
    result.set(key, value)
  }
  for (const field of FIELD_NAMES) {
    if (!Object.hasOwn(tags, field) || NUMBER_PAIRS.has(field)) continue
    assign(field, tags[field] === null ? '' : String(tags[field]), format === 'mp3' ? MP3_NATIVE_KEYS[field] : undefined)
  }
  for (const [numberField, totalField] of PAIRS) {
    const numberEdited = Object.hasOwn(tags, numberField)
    const totalEdited = Object.hasOwn(tags, totalField)
    if (!numberEdited && !totalEdited) continue
    const [oldNumber = '', oldEmbeddedTotal] = tagValue(existing, numberField)?.split('/') ?? []
    const oldSeparateTotal = tagValue(existing, totalField)
    const number = numberEdited ? tags[numberField] === null ? '' : String(tags[numberField]) : oldNumber
    const nextTotal = tags[totalField] === null ? '' : String(tags[totalField])
    if (!totalEdited) {
      // Preserve the exact existing denominator and any independent total tag.
      assign(numberField, oldEmbeddedTotal ? `${number || '0'}/${oldEmbeddedTotal}` : number)
    } else if (format === 'mp3') {
      if (oldSeparateTotal !== null) assign(totalField, '')
      assign(numberField, nextTotal ? `${number || '0'}/${nextTotal}` : number)
    } else {
      if (numberEdited || oldEmbeddedTotal !== undefined) assign(numberField, number === '0' ? '' : number)
      assign(totalField, nextTotal)
    }
  }
  return result
}

function orderedTags(tags: TagMap | undefined, ignoreFields: ReadonlySet<string> = new Set(), ignoreMuxer = false): [string, string][] {
  return Object.entries(lowerTags(tags))
    .filter(([key, value]) => !ignoreFields.has(key) && !(ignoreMuxer && key === 'encoder' && /^Lavf\d+(?:\.\d+)*$/u.test(value)))
    .sort(([a], [b]) => a.localeCompare(b))
}

function isArtwork(stream: ProbeStream): boolean {
  return stream.codec_type === 'video' && stream.disposition?.attached_pic === 1
}

function coverForRead(probe: ProbeResult): CoverPreviewStream | null {
  const streams = probe.streams ?? []
  const candidates = streams.flatMap((stream, index) => {
    const { codec_name: codec, width, height } = stream
    if (!isArtwork(stream) || !width || !height || width < 1 || height < 1 || width > MAX_PREVIEW_SOURCE_DIMENSION
      || height > MAX_PREVIEW_SOURCE_DIMENSION || width * height > MAX_PREVIEW_SOURCE_PIXELS
      || !codec || !Object.hasOwn(PREVIEW_SOURCE_FORMATS, codec)) return []
    return [{ index, format: PREVIEW_SOURCE_FORMATS[codec as keyof typeof PREVIEW_SOURCE_FORMATS] }]
  })
  return candidates.find(candidate => isFrontCover(streams[candidate.index])) ?? candidates[0] ?? null
}

const FRONT_COVER = 'Cover (front)'
function isFrontCover(stream: ProbeStream): boolean {
  return isArtwork(stream) && lowerTags(stream.tags).comment === FRONT_COVER
}

function coverStreams(source: ProbeResult) {
  const streams = source.streams ?? []
  const front = streams.map((stream, index) => isFrontCover(stream) ? index : -1).filter(index => index >= 0)
  if (front.length > 1) throw error('preserve') // No unambiguous front picture to replace.
  const inputIndex = front[0] ?? -1
  const firstArtwork = streams.findIndex(isArtwork)
  const outputIndex = firstArtwork === -1 ? streams.length : firstArtwork
  const maps = streams.flatMap((_, index) => [
    ...(index === firstArtwork ? ['-map', '1:v:0'] : []), ...(index === inputIndex ? [] : ['-map', `0:${index}`]),
  ])
  if (firstArtwork === -1) maps.push('-map', '1:v:0')
  return { inputIndex, outputIndex, maps }
}

function mediaShape(probe: ProbeResult, omitIndex = -1) {
  return {
    streams: probe.streams?.filter((_, index) => index !== omitIndex)
      .map(s => [s.codec_type, s.codec_name, s.sample_rate, s.channels, s.width, s.height,
        s.extradata_hash, orderedTags(s.tags), Object.entries(s.disposition ?? {}).filter(([, value]) => value !== 0).sort()]),
    chapters: probe.chapters?.map(c => [c.start_time, c.end_time, orderedTags(c.tags)]) ?? [],
  }
}

function verifiedStage(source: ProbeResult, staged: ProbeResult, tags: Tags, assignments: Map<string, string>, cover?: ReturnType<typeof coverStreams>): Summary {
  const summary = summarize(staged)
  const sourceFormat = source.format?.format_name?.split(',')[0]
  const ignored = new Set(FIELD_NAMES.filter(field => Object.hasOwn(tags, field))
    .flatMap(field => aliases(field, lowerTags(source.format?.tags), sourceFormat)))
  const prior = summarize(source)
  const stagedTags = lowerTags(staged.format?.tags)
  for (const [number, total] of PAIRS) {
    // An explicit total update may also change the paired frame/container value.
    if (Object.hasOwn(tags, total)) {
      for (const key of aliases(number)) if (assignments.has(TAG_KEYS[number])) ignored.add(key)
      if (!Object.hasOwn(tags, number) && summary[number] !== prior[number]) throw error('preserve')
    }
    if (Object.hasOwn(tags, number) && !Object.hasOwn(tags, total) && summary[total] !== prior[total]) throw error('preserve')
    for (const field of [number, total]) {
      const assigned = assignments.get(TAG_KEYS[field])
      if (assigned !== undefined && (tagValue(stagedTags, field) ?? '') !== assigned) throw error('preserve')
    }
  }
  if (staged.format?.format_name !== source.format?.format_name
    || JSON.stringify(mediaShape(source, cover?.inputIndex)) !== JSON.stringify(mediaShape(staged, cover?.outputIndex))
    || JSON.stringify(orderedTags(source.format?.tags, ignored, true)) !== JSON.stringify(orderedTags(staged.format?.tags, ignored, true))) throw error('preserve')
  for (const field of FIELD_NAMES) {
    if (Object.hasOwn(tags, field) && summary[field] !== tags[field]) throw error('preserve')
  }
  return summary
}

function nodeId3Patch(tags: Tags, cover?: Cover): NodeID3.Tags | undefined {
  const result: NodeID3.Tags = {}
  const text = (value: string | number): string => String(value)
  for (const [field, value] of Object.entries(tags) as [TagField, string | number | null][]) {
    if (value === null) return undefined
    switch (field) {
      case 'title': result.title = text(value); break
      case 'artist': result.artist = text(value); break
      case 'album': result.album = text(value); break
      case 'albumArtist': result.performerInfo = text(value); break
      case 'genre': result.genre = text(value); break
      case 'date': result.year = text(value).slice(0, 4); break
      case 'trackNumber':
      case 'trackTotal':
      case 'discNumber':
      case 'discTotal':
        break
      case 'composer': result.composer = text(value); break
      case 'lyricist': result.textWriter = text(value); break
      case 'language': result.language = text(value); break
      case 'isrc': result.ISRC = text(value); break
      case 'bpm': result.bpm = text(value); break
      case 'publisher': result.publisher = text(value); break
      case 'copyright': result.copyright = text(value); break
      case 'comment': result.comment = { language: 'chi', text: text(value) }; break
      case 'lyrics': result.unsynchronisedLyrics = { language: 'chi', text: text(value) }; break
      case 'tags': result.userDefinedText = [{ description: 'tags', value: text(value) }]; break
      case 'compilation': return undefined
    }
  }
  if (tags.trackNumber !== undefined && tags.trackNumber !== null) {
    result.trackNumber = `${tags.trackNumber}${tags.trackTotal ? `/${tags.trackTotal}` : ''}`
  } else if (tags.trackTotal !== undefined && tags.trackTotal !== null) {
    return undefined
  }
  if (tags.discNumber !== undefined && tags.discNumber !== null) {
    result.partOfSet = `${tags.discNumber}${tags.discTotal ? `/${tags.discTotal}` : ''}`
  } else if (tags.discTotal !== undefined && tags.discTotal !== null) {
    return undefined
  }
  if (cover) {
    result.image = {
      mime: cover.format === 'jpeg' ? 'image/jpeg' : 'image/png',
      type: { id: 3, name: 'front cover' },
      description: 'cover',
      imageBuffer: cover.bytes,
    }
  }
  return result
}

export interface LocalTrackDependencies {
  getMappings(): MappingSnapshot
  getSongPath(id: string): Promise<{ path?: string } | null>
  dataRoot: string
  runMedia?: MediaRunner
  index?: LocalTrackIndex
}

function mappingKey({ mappings, revision }: MappingSnapshot): string {
  return JSON.stringify([revision, mappings.map(({ remoteDir, localDir }) => [remoteDir, localDir])])
}

type LocatedTrack = { key: string; root: string; relative: string; track: OpenTrack }
type IdentifiedMetadata = LocalTrackMetadata & { id: string }
type PatchResult = LocalTrackMetadata & { artworkWritten?: true }

function removeOwnedStage(filename: string, fd: number): void {
  try {
    if (identify(lstatSync(filename, { bigint: true })) === identify(fstatSync(fd, { bigint: true }))) unlinkSync(filename)
  } catch { /* never remove other files if the staging entry was replaced */ }
}

export class LocalTrackService {
  private readonly cache = new Map<string, { fingerprint: string; expires: number; summary: Summary }>()
  private readonly probes = new Map<string, Promise<{ raw: ProbeResult; summary: Summary }>>()
  private readonly recentProbes = new Map<string, { expires: number; raw: ProbeResult }>()
  private readonly largeProbes = new WeakSet<ProbeResult>()
  private readonly writes = new Set<string>()
  private readonly runMedia: MediaRunner

  constructor(private readonly deps: LocalTrackDependencies) {
    this.runMedia = deps.runMedia ?? runLocalMedia
  }

  private ensureMappings(key: string): void {
    if (mappingKey(this.deps.getMappings()) !== key) throw error('conflict')
  }

  private relativeRoot(root: string): string {
    const relative = path.relative(this.deps.dataRoot, root)
    if (!path.isAbsolute(root) || !relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw error('path')
    return relative
  }

  private validateRoot(root: string, relative = this.relativeRoot(root)): void {
    let directory = this.deps.dataRoot
    if (!lstatSync(directory).isDirectory()) throw error('path')
    for (const component of relative.split(path.sep)) {
      directory = path.join(directory, component)
      if (!lstatSync(directory).isDirectory()) throw error('path')
    }
  }

  private mappingSnapshot() {
    const snapshot = this.deps.getMappings()
    if (!snapshot.mappings.length) throw error('unmapped')
    return { snapshot, key: mappingKey(snapshot) }
  }

  private locatePath(songPath: string, { snapshot, key } = this.mappingSnapshot(), onAttempt?: (filename: string) => void): LocatedTrack {
    const { root, relative } = selectMapping(snapshot.mappings, songPath)
    const relativeRoot = this.relativeRoot(root)
    // Report the configured candidate, not a resolved symlink or a tool's error output.
    onAttempt?.(path.join(root, relative))
    try { this.validateRoot(root, relativeRoot) } catch { throw error('path') }
    return { key, root, relative, track: openTrack(root, relative) }
  }

  private async locate(id: string, onAttempt?: (filename: string) => void): Promise<LocatedTrack> {
    const mapping = this.mappingSnapshot()
    const song = await this.deps.getSongPath(id)
    this.ensureMappings(mapping.key)
    if (!song) throw error('notFound')
    return this.locatePath(song.path ?? '', mapping, onAttempt)
  }

  private verify(loc: LocatedTrack) {
    this.ensureMappings(loc.key)
    try { this.validateRoot(loc.root) } catch { throw error('conflict') }
    verifyTrack(loc.root, loc.relative, loc.track)
  }

  private async probe(fd: number): Promise<ProbeResult> {
    const output = await this.runMedia('ffprobe', [
      '-v', 'error', ...INPUT_OPTIONS, '-show_format', '-show_streams', '-show_chapters',
      '-show_data_hash', 'sha256', '-of', 'json', '-i', FD_INPUT,
    ], [fd])
    let parsed: unknown
    try { parsed = JSON.parse(output) } catch { throw error('probe', 'probe_invalid_response') }
    if (!row(parsed) || (parsed.streams !== undefined && (!Array.isArray(parsed.streams) || !parsed.streams.every(row)))
      || (parsed.format !== undefined && !row(parsed.format))) throw error('probe', 'probe_invalid_response')
    const probe = parsed as ProbeResult
    if (output.length > MAX_CACHED_PROBE_CHARS) this.largeProbes.add(probe)
    return probe
  }

  private async streamHashes(fd: number, count: number, omitIndex = -1): Promise<string[]> {
    // Streamhash validates dimensions even with stream copy. Do not map the
    // selected old front cover: it can be unreadable and is being discarded.
    const maps = omitIndex === -1 ? ['-map', '0'] : Array.from({ length: count }, (_, index) => index)
      .flatMap(index => index === omitIndex ? [] : ['-map', `0:${index}`])
    let output: string
    try {
      output = await this.runMedia('ffmpeg', [
        '-v', 'error', '-xerror', '-nostdin', ...INPUT_OPTIONS, '-i', FD_INPUT,
        ...maps, '-c', 'copy', '-f', 'streamhash', '-hash', 'sha256', '-',
      ], [fd])
    } catch (err) {
      if (err instanceof LocalTrackError && err.code === 'remux_failed') throw error('preserve', 'stream_verification_failed')
      throw err
    }
    const lines = output.trim().split('\n')
    if (lines.length !== count - (omitIndex === -1 ? 0 : 1)) throw error('preserve', 'stream_verification_failed')
    return lines.map((line, index) => {
      const parts = /^(\d+),[a-z],SHA256=([0-9a-f]{64})$/u.exec(line)
      if (!parts || Number(parts[1]) !== index) throw error('preserve', 'stream_verification_failed')
      return parts[2]
    })
  }

  private remember(track: OpenTrack, fingerprint: string, summary: Summary, raw?: ProbeResult): void {
    this.cache.delete(track.visiblePath)
    const textSize = Object.values(summary).reduce<number>((total, value) => total + (typeof value === 'string' ? value.length : 0), 0)
    if (textSize <= MAX_CACHED_PROBE_CHARS) {
      this.cache.set(track.visiblePath, { fingerprint, summary, expires: Date.now() + CACHE_TTL_MS })
      if (this.cache.size > CACHE_SIZE) this.cache.delete(this.cache.keys().next().value!)
    }
    if (raw && !this.largeProbes.has(raw)) {
      this.recentProbes.delete(fingerprint)
      this.recentProbes.set(fingerprint, { raw, expires: Date.now() + CACHE_TTL_MS })
      // Full probe output is retained only for recent foreground reads and writes.
      if (this.recentProbes.size > 8) this.recentProbes.delete(this.recentProbes.keys().next().value!)
    }
    try { this.deps.index?.put(indexKey(track.visiblePath), indexFingerprint(track), summary) } catch { /* loss of cache must not fail reads or a completed write */ }
  }

  private result(loc: LocatedTrack, stat: BigIntStats, fingerprint: string, { coverPreviewStream: _coverPreviewStream, ...summary }: Summary): LocalTrackMetadata {
    const { relative, track } = loc
    const localDisplayPath = path.relative(this.deps.dataRoot, track.visiblePath).split(path.sep).join('/')
    const writable = writableType(relative, summary, stat)
    return { path: relative, localDisplayPath, fileName: path.basename(relative), size: Number(stat.size), fingerprint,
      editable: !!writable, capabilities: trackCapabilities(summary.format, writable), ...summary }
  }

  async read(id: string, onAttempt?: (filename: string) => void): Promise<IdentifiedMetadata> {
    return { id, ...await this.readLocated(await this.locate(id, onAttempt)) }
  }

  private locateClient(body: unknown): LocatedTrack {
    if (!row(body) || Object.keys(body).some(key => key !== 'path')) throw error('invalid')
    // The configured mapping is the trust boundary; this does not query the Navidrome catalog.
    return this.locatePath(parseClientPath(body.path))
  }

  async readByPath(body: unknown): Promise<LocalTrackMetadata> {
    return this.readLocated(this.locateClient(body))
  }

  /** Warm the same verified index as a user read, with foreground operations taking priority. */
  async warmByPath(songPath: string, signal: AbortSignal): Promise<'done' | 'busy' | 'unavailable'> {
    if (signal.aborted || !this.deps.index) return 'unavailable'
    if (mediaJobs > 0 || this.writes.size > 0 || this.probes.size > 0) return 'busy'
    let loc: LocatedTrack | undefined
    try {
      loc = this.locatePath(songPath)
      const { track } = loc
      await this.readSummary(loc, fingerprintOf(track.visiblePath, track.stat, loc.key), signal)
      return 'done'
    } catch (err) {
      if (err instanceof LocalTrackError) {
        if (err.code === 'media_busy') return 'busy'
        if (err.code === 'media_tool_unavailable' || err.code === 'library_not_mapped') return 'unavailable'
      }
      return 'done' // a missing, changed or unprobeable file must not stall the plan
    } finally {
      if (loc) {
        closeSync(loc.track.sourceFd)
        closeSync(loc.track.directoryFd)
      }
    }
  }

  private async readSummary(loc: LocatedTrack, fingerprint: string, warmSignal?: AbortSignal): Promise<Summary> {
    const { track } = loc
    this.verify(loc)
    const cached = this.cache.get(track.visiblePath)
    if (cached?.fingerprint === fingerprint && cached.expires > Date.now()) {
      this.cache.delete(track.visiblePath)
      this.cache.set(track.visiblePath, cached)
      return cached.summary
    }
    try {
      const summary = asIndexSummary(this.deps.index?.get(indexKey(track.visiblePath), indexFingerprint(track)))
      if (summary) return summary
    } catch { /* a missing/locked/corrupt index behaves like a cache miss */ }
    let probe = this.probes.get(fingerprint)
    const created = !probe
    if (!probe) {
      // The creator retains its fd until the shared probe settles. Every caller validates its own fd.
      probe = this.probe(track.sourceFd).then(raw => ({ raw, summary: summarize(raw) }))
        .finally(() => { this.probes.delete(fingerprint) })
      this.probes.set(fingerprint, probe)
    }
    const { raw, summary } = await probe
    this.verify(loc)
    if (created && !warmSignal?.aborted) {
      this.remember(track, fingerprint, summary, warmSignal ? undefined : raw)
    }
    return summary
  }

  private async readLocated(loc: LocatedTrack): Promise<LocalTrackMetadata> {
    const { track } = loc
    try {
      const fingerprint = fingerprintOf(track.visiblePath, track.stat, loc.key)
      const summary = await this.readSummary(loc, fingerprint)
      this.verify(loc)
      return this.result(loc, track.stat, fingerprint, summary)
    } finally {
      closeSync(track.sourceFd)
      closeSync(track.directoryFd)
    }
  }

  async readCover(id: string): Promise<CoverResponse> {
    return this.readCoverLocated(await this.locate(id))
  }

  async readCoverByPath(body: unknown): ReturnType<LocalTrackService['readCover']> {
    return this.readCoverLocated(this.locateClient(body))
  }

  private async readCoverLocated(loc: LocatedTrack): ReturnType<LocalTrackService['readCover']> {
    const { track } = loc
    try {
      const summary = await this.readSummary(loc, fingerprintOf(track.visiblePath, track.stat, loc.key))
      this.verify(loc)
      const cover = summary.coverPreviewStream
      if (!cover || !trackCapabilities(summary.format).cover.read) throw error('coverUnavailable')
      const bytes = await runMediaBytes('ffmpeg', [
        '-v', 'error', '-nostdin', ...INPUT_OPTIONS, '-i', FD_INPUT,
        '-map', `0:${cover.index}`, '-frames:v', '1', '-c:v', 'copy', '-f', 'image2pipe', 'pipe:1',
      ], [track.sourceFd], MAX_PREVIEW_SOURCE_BYTES, true)
      const preview = await makeCoverPreview(cover, bytes)
      this.verify(loc)
      return preview
    } finally {
      closeSync(track.sourceFd)
      closeSync(track.directoryFd)
    }
  }

  async update(id: string, body: unknown): Promise<PatchResult & { id: string }> {
    const patch = parsePatch(body)
    const metadata = await this.updateLocated(await this.locate(id), patch)
    return patch.cover ? { id, ...metadata, artworkWritten: true } : { id, ...metadata }
  }

  async updateByPath(body: unknown): Promise<PatchResult> {
    if (!row(body)) throw error('invalid')
    const { path: value, ...fields } = body
    const songPath = parseClientPath(value)
    const patch = parsePatch(fields)
    const metadata = await this.updateLocated(this.locatePath(songPath), patch)
    return patch.cover ? { ...metadata, artworkWritten: true } : metadata
  }

  private async updateLocated(loc: LocatedTrack, { fingerprint, tags, cover }: TrackPatch): Promise<LocalTrackMetadata> {
    const { track, relative } = loc
    const lockKey = identify(track.stat)
    let locked = false
    let stagedPath: string | undefined
    let stagedFd: number | undefined
    let coverPath: string | undefined
    let coverFd: number | undefined
    try {
      if (this.writes.has(lockKey) || fingerprint !== fingerprintOf(track.visiblePath, track.stat, loc.key)) throw error('conflict')
      this.writes.add(lockKey)
      locked = true
      this.verify(loc)
      const recent = this.recentProbes.get(fingerprint)
      const source = recent && recent.expires > Date.now() ? recent.raw : await this.probe(track.sourceFd)
      const format = writableType(relative, summarize(source), track.stat)
      if (!format) throw error('uneditable')
      this.verify(loc)
      const native = format === 'mp3' ? mp3Native(track.sourceFd, tags) : undefined
      const nativePictures = native?.pictures ?? checkFlacBlocks(track.sourceFd)
      if (nativePictures !== (source.streams ?? []).filter(isArtwork).length) throw error('preserve')

      const artwork = cover ? coverStreams(source) : undefined
      const dimensions = cover ? await validateCover(cover) : undefined
      const sourceHashes = artwork ? await this.streamHashes(track.sourceFd, source.streams?.length ?? 0, artwork.inputIndex) : undefined
      this.verify(loc)
      if (cover) {
        coverPath = path.join(track.parentPath, `.music-hub-cover-${randomUUID()}.tmp`)
        coverFd = openSync(coverPath, stageFlags, 0o600)
        // FFmpeg receives only the open descriptor, not a user-provided path or URL.
        unlinkSync(coverPath)
        coverPath = undefined
        for (let offset = 0; offset < cover.bytes.length;) {
          const written = writeSync(coverFd, cover.bytes, offset, cover.bytes.length - offset, offset)
          if (written <= 0) throw error('io')
          offset += written
        }
      }

      stagedPath = path.join(track.parentPath, `.music-hub-${randomUUID()}.tmp`)
      stagedFd = openSync(stagedPath, stageFlags, 0o600)
      const assignments = tagsForWrite(source, tags, format)
      const metadata = [...assignments].flatMap(([key, value]) => ['-metadata', `${key}=${value}`])
      const imageInput = cover ? [ '-protocol_whitelist', 'file', '-f', `${cover.format}_pipe`, '-i', FD_COVER ] : []
      const imageTags = artwork ? [ `-metadata:s:${artwork.outputIndex}`, `comment=${FRONT_COVER}`, `-disposition:${artwork.outputIndex}`, 'attached_pic' ] : []
      let usedNodeId3Fallback = false
      try {
        await this.runMedia('ffmpeg', [
          '-v', 'error', '-nostdin', '-y', ...INPUT_OPTIONS, '-i', FD_INPUT, ...imageInput,
          ...artwork?.maps ?? ['-map', '0'], '-map_metadata', '0', '-map_chapters', '0', '-c', 'copy',
          ...metadata, ...imageTags, ...(native ? ['-id3v2_version', String(native.version)] : []), '-f', format, FD_OUTPUT,
        ], [track.sourceFd, stagedFd, ...(coverFd === undefined ? [] : [coverFd])])
      } catch (err) {
        if (format !== 'mp3' || !(err instanceof LocalTrackError && err.code === 'remux_failed')) throw err
        const nodeTags = nodeId3Patch(tags, cover)
        if (!nodeTags) throw err
        try {
          const sourceSize = Number(fstatSync(track.sourceFd, { bigint: true }).size)
          if (!Number.isSafeInteger(sourceSize) || sourceSize < 0 || sourceSize > 512 * 1024 * 1024) throw err
          const original = readExact(track.sourceFd, sourceSize, 0)
          const updated = NodeID3.update(nodeTags, original)
          if (!Buffer.isBuffer(updated) || !updated.length) throw err
          writeSync(stagedFd, updated, 0, updated.length, 0)
          ftruncateSync(stagedFd, updated.length)
          usedNodeId3Fallback = true
        } catch {
          throw err
        }
      }
      const staged = await this.probe(stagedFd)
      let summary: Summary
      if (usedNodeId3Fallback) {
        const prior = summarize(source)
        const stagedSummary = summarize(staged)
        for (const field of FIELD_NAMES) {
          if (!Object.hasOwn(tags, field)) {
            if (stagedSummary[field] !== prior[field]) throw error('preserve')
            continue
          }
          const expected = tags[field]
          if (expected === null) continue
          const actual = stagedSummary[field]
          if (field === 'date' && typeof expected === 'string' && typeof actual === 'string'
            && expected.length > 4 && actual === expected.slice(0, 4)) continue
          if (actual !== expected) throw error('preserve')
        }
        if (cover && !stagedSummary.hasArtwork) throw error('preserve')
        if (native) {
          const stagedNative = mp3Native(stagedFd, tags)
          if (!cover && stagedNative.pictures !== native.pictures) throw error('preserve')
          if (cover && stagedNative.pictures < 1) throw error('preserve')
        }
        summary = stagedSummary
      } else {
        summary = verifiedStage(source, staged, tags, assignments, artwork)
        if (cover && artwork && dimensions && sourceHashes) {
          const streams = staged.streams ?? []
          const picture = streams[artwork.outputIndex]
          if (!picture || !isFrontCover(picture) || streams.filter(isFrontCover).length !== 1
            || picture.codec_name !== (cover.format === 'jpeg' ? 'mjpeg' : 'png')
            || picture.width !== dimensions.width || picture.height !== dimensions.height) throw error('preserve')
          const stagedHashes = await this.streamHashes(stagedFd, streams.length)
          const expected = createHash('sha256').update(cover.bytes).digest('hex')
          if (stagedHashes[artwork.outputIndex] !== expected
            || sourceHashes.join() !== stagedHashes.filter((_, index) => index !== artwork.outputIndex).join()) throw error('preserve')
        }
        const stagedNative = native ? mp3Native(stagedFd, tags) : undefined
        if (native && JSON.stringify(native.opaque) !== JSON.stringify(stagedNative?.opaque)) throw error('preserve')
        const stagedPictureCount = stagedNative?.pictures ?? checkFlacBlocks(stagedFd)
        if (stagedPictureCount !== (staged.streams ?? []).filter(isArtwork).length) throw error('preserve')
      }
      const stagedStat = fstatSync(stagedFd, { bigint: true })
      if (stagedStat.uid !== track.stat.uid || stagedStat.gid !== track.stat.gid) {
        fchownSync(stagedFd, Number(track.stat.uid), Number(track.stat.gid))
      }
      fchmodSync(stagedFd, Number(track.stat.mode & 0o777n))
      fsyncSync(stagedFd)
      this.verify(loc)
      if (statKey(lstatSync(stagedPath, { bigint: true })) !== statKey(fstatSync(stagedFd, { bigint: true }))) throw error('conflict')
      // No awaits between the final path/identity checks and the atomic rename.
      renameSync(stagedPath, path.join(track.parentPath, path.basename(track.visiblePath)))
      stagedPath = undefined
      const newStat = fstatSync(stagedFd, { bigint: true })
      const newFingerprint = fingerprintOf(track.visiblePath, newStat, loc.key)
      this.recentProbes.delete(fingerprint)
      this.remember({ ...track, stat: newStat }, newFingerprint, summary, staged)
      return this.result(loc, newStat, newFingerprint, summary)
    } catch (err) {
      if (err instanceof LocalTrackError) throw err
      throw error('io')
    } finally {
      if (coverFd !== undefined) {
        if (coverPath) removeOwnedStage(coverPath, coverFd)
        closeSync(coverFd)
      }
      if (stagedFd !== undefined) {
        if (stagedPath) removeOwnedStage(stagedPath, stagedFd)
        closeSync(stagedFd)
      }
      if (locked) this.writes.delete(lockKey)
      closeSync(track.sourceFd)
      closeSync(track.directoryFd)
    }
  }
}
