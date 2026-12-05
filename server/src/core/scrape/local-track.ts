import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync, constants, fchmodSync, fchownSync, fstatSync, fsyncSync,
  lstatSync, openSync, readSync, renameSync, unlinkSync, type BigIntStats,
} from 'node:fs'
import path from 'node:path'

const TAG_KEYS = {
  title: 'title', artist: 'artist', album: 'album', albumArtist: 'album_artist',
  genre: 'genre', date: 'date', trackNumber: 'track', discNumber: 'disc',
  composer: 'composer', comment: 'comment', lyrics: 'lyrics',
} as const
const FIELD_NAMES = Object.keys(TAG_KEYS) as TagField[]
type TagField = keyof typeof TAG_KEYS
type TagValues = {
  [K in TagField]: (K extends 'trackNumber' | 'discNumber' ? number : string) | null
}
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
  size: number
  format: string | null
  duration: number | null
  bitRate: number | null
  sampleRate: number | null
  channels: number | null
  bitDepth: number | null
  editable: boolean
  fingerprint: string
}

export class LocalTrackError extends Error {
  constructor(readonly statusCode: number, readonly code: string, message: string) {
    super(message)
  }
}

function error(code: 'invalid' | 'unmapped' | 'notFound' | 'path' | 'conflict' | 'uneditable' | 'busy' | 'toolUnavailable' | 'probe' | 'remux' | 'preserve' | 'io'): LocalTrackError {
  const errors = {
    invalid: [400, 'invalid_metadata', '元数据请求无效，或包含不可编辑字段。'],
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
  return new LocalTrackError(...errors[code] as [number, string, string])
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

type TrackPatch = { fingerprint: string; tags: Tags }

function parsePatch(body: unknown): TrackPatch {
  if (!row(body) || Object.keys(body).some(key => key !== 'fingerprint' && key !== 'tags')
    || typeof body.fingerprint !== 'string' || !/^[a-f0-9]{64}$/u.test(body.fingerprint) || !row(body.tags)) throw error('invalid')
  const entries = Object.entries(body.tags)
  const values: [string, string | number | null][] = []
  if (!entries.length || entries.length > FIELD_NAMES.length) throw error('invalid')
  for (const [key, value] of entries) {
    if (!Object.hasOwn(TAG_KEYS, key)) throw error('invalid')
    if (value === null || value === '') {
      values.push([key, null]) // explicit removal; omitted fields stay unchanged
    } else if (key === 'trackNumber' || key === 'discNumber') {
      const number = typeof value === 'string' && /^\d{1,4}$/u.test(value) ? Number(value) : value
      if (typeof number !== 'number' || !Number.isInteger(number) || number < 1 || number > 9999) throw error('invalid')
      values.push([key, number])
    } else {
      if (typeof value !== 'string' || !value.trim() || value.length > (key === 'lyrics' ? 32_768 : 2048)
        || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)) throw error('invalid')
      values.push([key, value])
    }
  }
  return { fingerprint: body.fingerprint, tags: Object.fromEntries(values) as Tags }
}

const AUDIO_FORMATS = 'mp3,flac,mov,ogg,wav,aac,ape,aiff,asf,wv,tta,dsf'
const INPUT_OPTIONS = ['-protocol_whitelist', 'file', '-format_whitelist', AUDIO_FORMATS]
const FD_ROOT = process.platform === 'linux' ? '/proc/self/fd' : '/dev/fd'
const FD_INPUT = `file:${FD_ROOT}/3`
const FD_OUTPUT = `file:${FD_ROOT}/4`
const CACHE_SIZE = 128
const CACHE_TTL_MS = 5 * 60_000
const MAX_MEDIA_JOBS = 4
let mediaJobs = 0

export async function runLocalMedia(tool: MediaTool, args: string[], fds: number[]): Promise<string> {
  if (mediaJobs >= MAX_MEDIA_JOBS) throw error('busy')
  mediaJobs++
  try {
    return await new Promise((resolve, reject) => {
      const child = spawn(tool, args, { stdio: ['ignore', 'pipe', 'ignore', ...fds], windowsHide: true })
      const stdout: Buffer[] = []
      let size = 0
      let stopped = false
      const timer = setTimeout(() => { stopped = true; child.kill('SIGKILL') }, tool === 'ffprobe' ? 12_000 : 60_000)
      child.stdout!.on('data', (chunk: Buffer) => {
        size += chunk.byteLength
        if (size > 2 * 1024 * 1024) { stopped = true; child.kill('SIGKILL') }
        else stdout.push(chunk)
      })
      let unavailable = false
      child.on('error', (err: NodeJS.ErrnoException) => { unavailable = err.code === 'ENOENT' })
      child.on('close', code => {
        clearTimeout(timer)
        if (!stopped && code === 0) resolve(Buffer.concat(stdout).toString('utf8'))
        else reject(error(unavailable ? 'toolUnavailable' : tool === 'ffprobe' ? 'probe' : 'remux'))
      })
    })
  } finally {
    mediaJobs--
  }
}

const identify = (stat: BigIntStats): string => `${stat.dev}:${stat.ino}`
const statKey = (stat: BigIntStats): string => [identify(stat), stat.size, stat.mode, stat.uid, stat.gid, stat.nlink, stat.mtimeNs, stat.ctimeNs].join(':')
const fingerprintOf = (file: string, stat: BigIntStats, mappingKey: string): string => createHash('sha256')
  .update(`${file}\0${statKey(stat)}\0${mappingKey}`).digest('hex')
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
  trackNumber: ['tracknumber'], discNumber: ['discnumber'],
}
const aliases = (field: TagField): string[] => [TAG_KEYS[field], ...TAG_ALIASES[field] ?? []]

function asPositive(value: unknown): number | null {
  const parsed = typeof value === 'string' && value.trim() ? Number(value) : value
  return typeof parsed === 'number' && Number.isFinite(parsed) && parsed > 0 ? parsed : null
}

function summarize(probe: ProbeResult) {
  const audio = probe.streams?.find(stream => stream.codec_type === 'audio')
  if (!probe.format || !audio) throw error('probe')
  const sourceTags = { ...lowerTags(audio.tags), ...lowerTags(probe.format.tags) }
  const tagEntries = FIELD_NAMES.map(field => {
    const value = aliases(field).map(key => sourceTags[key]).find(value => typeof value === 'string' && value !== '') ?? null
    return [field, field === 'trackNumber' || field === 'discNumber' ? asPositive(value?.split('/')[0]) : value]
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
  }
}

type Summary = ReturnType<typeof summarize>

function writableType(file: string, parsed: Summary, stat: BigIntStats): WriteFormat | undefined {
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

function mp3Native(fd: number, tags: Tags): { version: number; opaque: string[] } {
  const size = Number(fstatSync(fd, { bigint: true }).size)
  if ((size >= 128 && readExact(fd, 3, size - 128).toString() === 'TAG')
    || (size >= 32 && readExact(fd, 8, size - 32).toString() === 'APETAGEX')) throw error('preserve')
  const header = readExact(fd, 10, 0)
  if (header.subarray(0, 3).toString() !== 'ID3') return { version: 4, opaque: [] }
  const version = header[3]
  if ((version !== 3 && version !== 4) || header[5] !== 0) throw error('preserve')
  const length = synchsafe(header, 6)
  if (length > MAX_NATIVE_TAG_BYTES || length + 10 > size) throw error('preserve')
  const payload = readExact(fd, length, 10)
  const opaque: string[] = []
  const singleText = new Set<string>()
  for (let offset = 0; offset < length && payload[offset];) {
    const id = payload.subarray(offset, offset + 4).toString('ascii')
    if (offset + 10 > length || !/^[A-Z0-9]{4}$/u.test(id)) throw error('preserve')
    const frameLength = version === 3 ? payload.readUInt32BE(offset + 4) : synchsafe(payload, offset + 4)
    const end = offset + 10 + frameLength
    if (!frameLength || end > length || payload.readUInt16BE(offset + 8)) throw error('preserve')
    if (id.startsWith('T') && id !== 'TXXX') {
      if (singleText.has(id)) throw error('preserve')
      singleText.add(id)
    } else if (id !== 'TXXX' && id !== 'APIC' && !(id === 'COMM' && Object.hasOwn(tags, 'comment'))
      && !(id === 'USLT' && Object.hasOwn(tags, 'lyrics'))) {
      opaque.push(`${id}:${createHash('sha256').update(payload.subarray(offset + 10, end)).digest('hex')}`)
    }
    offset = end
  }
  return { version, opaque: opaque.sort() }
}

function checkFlacBlocks(fd: number): void {
  if (readExact(fd, 4, 0).toString() !== 'fLaC') throw error('preserve')
  let offset = 4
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
    if (header[0] & 0x80) return
    offset += length
  }
  throw error('preserve')
}

function tagsForWrite(probe: ProbeResult, tags: Tags): Map<string, string> {
  const existing = lowerTags(probe.format?.tags)
  const result = new Map<string, string>()
  for (const field of FIELD_NAMES) {
    if (!Object.hasOwn(tags, field)) continue
    for (const key of aliases(field)) if (key !== TAG_KEYS[field] && Object.hasOwn(existing, key)) result.set(key, '')
    let value = tags[field] === null ? '' : String(tags[field])
    if (value && (field === 'trackNumber' || field === 'discNumber')) {
      const prior = aliases(field).map(key => existing[key]).find(value => typeof value === 'string' && value !== '')
      const total = prior?.split('/')[1]
      if (total) value += `/${total}`
    }
    result.set(TAG_KEYS[field], value)
  }
  return result
}

function orderedTags(tags: TagMap | undefined, ignoreFields: ReadonlySet<string> = new Set(), ignoreMuxer = false): [string, string][] {
  return Object.entries(lowerTags(tags))
    .filter(([key, value]) => !ignoreFields.has(key) && !(ignoreMuxer && key === 'encoder' && /^Lavf\d+(?:\.\d+)*$/u.test(value)))
    .sort(([a], [b]) => a.localeCompare(b))
}

function mediaShape(probe: ProbeResult) {
  return {
    streams: probe.streams?.map(s => [s.codec_type, s.codec_name, s.sample_rate, s.channels, s.width, s.height,
      s.extradata_hash, orderedTags(s.tags), Object.entries(s.disposition ?? {}).filter(([, value]) => value !== 0).sort()]),
    chapters: probe.chapters?.map(c => [c.start_time, c.end_time, orderedTags(c.tags)]) ?? [],
  }
}

function verifiedStage(source: ProbeResult, staged: ProbeResult, tags: Tags, assignments: Map<string, string>): Summary {
  const summary = summarize(staged)
  const ignored = new Set(FIELD_NAMES.filter(field => Object.hasOwn(tags, field)).flatMap(field => [...aliases(field)]))
  if (staged.format?.format_name !== source.format?.format_name
    || JSON.stringify(mediaShape(source)) !== JSON.stringify(mediaShape(staged))
    || JSON.stringify(orderedTags(source.format?.tags, ignored, true)) !== JSON.stringify(orderedTags(staged.format?.tags, ignored, true))) throw error('preserve')
  for (const field of FIELD_NAMES) {
    if (!Object.hasOwn(tags, field)) continue
    if (summary[field] !== tags[field]) throw error('preserve')
    if (field === 'trackNumber' || field === 'discNumber') {
      const assigned = assignments.get(TAG_KEYS[field])
      const stagedTags = lowerTags(staged.format?.tags)
      const actual = aliases(field).map(key => stagedTags[key]).find(Boolean)
      if (assigned && actual !== assigned) throw error('preserve')
    }
  }
  return summary
}

export interface LocalTrackDependencies {
  getMappings(): MappingSnapshot
  getSongPath(id: string): Promise<{ path?: string } | null>
  dataRoot: string
  runMedia?: MediaRunner
}

function mappingKey({ mappings, revision }: MappingSnapshot): string {
  return JSON.stringify([revision, mappings.map(({ remoteDir, localDir }) => [remoteDir, localDir])])
}

type LocatedTrack = { key: string; root: string; relative: string; track: OpenTrack }
type IdentifiedMetadata = LocalTrackMetadata & { id: string }

export class LocalTrackService {
  private readonly cache = new Map<string, { fingerprint: string; expires: number; summary: Summary }>()
  private readonly writes = new Set<string>()
  private readonly runMedia: MediaRunner

  constructor(private readonly deps: LocalTrackDependencies) {
    this.runMedia = deps.runMedia ?? runLocalMedia
  }

  private ensureMappings(key: string): void {
    if (mappingKey(this.deps.getMappings()) !== key) throw error('conflict')
  }

  private validateRoot(root: string): void {
    const relative = path.relative(this.deps.dataRoot, root)
    if (!path.isAbsolute(root) || !relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw error('path')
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

  private locatePath(songPath: string, { snapshot, key } = this.mappingSnapshot()): LocatedTrack {
    const { root, relative } = selectMapping(snapshot.mappings, songPath)
    try { this.validateRoot(root) } catch { throw error('path') }
    return { key, root, relative, track: openTrack(root, relative) }
  }

  private async locate(id: string): Promise<LocatedTrack> {
    const mapping = this.mappingSnapshot()
    const song = await this.deps.getSongPath(id)
    this.ensureMappings(mapping.key)
    if (!song) throw error('notFound')
    return this.locatePath(song.path ?? '', mapping)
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
    try { return JSON.parse(output) as ProbeResult } catch { throw error('probe') }
  }

  private remember(file: string, fingerprint: string, summary: Summary): void {
    this.cache.delete(file)
    this.cache.set(file, { fingerprint, summary, expires: Date.now() + CACHE_TTL_MS })
    if (this.cache.size > CACHE_SIZE) this.cache.delete(this.cache.keys().next().value!)
  }

  private result(loc: LocatedTrack, stat: BigIntStats, fingerprint: string, summary: Summary): LocalTrackMetadata {
    const { relative, track } = loc
    const localDisplayPath = path.relative(this.deps.dataRoot, track.visiblePath).split(path.sep).join('/')
    return { path: relative, localDisplayPath, size: Number(stat.size), fingerprint, editable: !!writableType(relative, summary, stat), ...summary }
  }

  async read(id: string): Promise<IdentifiedMetadata> {
    return { id, ...await this.readLocated(await this.locate(id)) }
  }

  async readByPath(body: unknown): Promise<LocalTrackMetadata> {
    if (!row(body) || Object.keys(body).some(key => key !== 'path')) throw error('invalid')
    // The configured mapping is the trust boundary; this does not query the Navidrome catalog.
    return this.readLocated(this.locatePath(parseClientPath(body.path)))
  }

  private async readLocated(loc: LocatedTrack): Promise<LocalTrackMetadata> {
    const { track } = loc
    try {
      this.verify(loc)
      const fingerprint = fingerprintOf(track.visiblePath, track.stat, loc.key)
      const cached = this.cache.get(track.visiblePath)
      if (cached?.fingerprint === fingerprint && cached.expires > Date.now()) {
        this.cache.delete(track.visiblePath)
        this.cache.set(track.visiblePath, cached)
        return this.result(loc, track.stat, fingerprint, cached.summary)
      }
      const summary = summarize(await this.probe(track.sourceFd))
      this.verify(loc)
      this.remember(track.visiblePath, fingerprint, summary)
      return this.result(loc, track.stat, fingerprint, summary)
    } finally {
      closeSync(track.sourceFd)
      closeSync(track.directoryFd)
    }
  }

  async update(id: string, body: unknown): Promise<IdentifiedMetadata> {
    const patch = parsePatch(body)
    return { id, ...await this.updateLocated(await this.locate(id), patch) }
  }

  async updateByPath(body: unknown): Promise<LocalTrackMetadata> {
    if (!row(body)) throw error('invalid')
    const { path: value, ...fields } = body
    const songPath = parseClientPath(value)
    const patch = parsePatch(fields)
    return this.updateLocated(this.locatePath(songPath), patch)
  }

  private async updateLocated(loc: LocatedTrack, { fingerprint, tags }: TrackPatch): Promise<LocalTrackMetadata> {
    const { track, relative } = loc
    const lockKey = identify(track.stat)
    let locked = false
    let stagedPath: string | undefined
    let stagedFd: number | undefined
    try {
      if (this.writes.has(lockKey) || fingerprint !== fingerprintOf(track.visiblePath, track.stat, loc.key)) throw error('conflict')
      this.writes.add(lockKey)
      locked = true
      this.verify(loc)
      const source = await this.probe(track.sourceFd)
      const format = writableType(relative, summarize(source), track.stat)
      if (!format) throw error('uneditable')
      this.verify(loc)
      const native = format === 'mp3' ? mp3Native(track.sourceFd, tags) : undefined
      if (format === 'flac') checkFlacBlocks(track.sourceFd)

      stagedPath = path.join(track.parentPath, `.music-hub-${randomUUID()}.tmp`)
      stagedFd = openSync(stagedPath, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | constants.O_NOFOLLOW, 0o600)
      const assignments = tagsForWrite(source, tags)
      const metadata = [...assignments].flatMap(([key, value]) => ['-metadata', `${key}=${value}`])
      await this.runMedia('ffmpeg', [
        '-v', 'error', '-nostdin', '-y', ...INPUT_OPTIONS, '-i', FD_INPUT,
        '-map', '0', '-map_metadata', '0', '-map_chapters', '0', '-c', 'copy',
        ...metadata, ...(native ? ['-id3v2_version', String(native.version)] : []), '-f', format, FD_OUTPUT,
      ], [track.sourceFd, stagedFd])
      const summary = verifiedStage(source, await this.probe(stagedFd), tags, assignments)
      if (native && JSON.stringify(native.opaque) !== JSON.stringify(mp3Native(stagedFd, tags).opaque)) throw error('preserve')
      if (format === 'flac') checkFlacBlocks(stagedFd)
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
      this.remember(track.visiblePath, newFingerprint, summary)
      return this.result(loc, newStat, newFingerprint, summary)
    } catch (err) {
      if (err instanceof LocalTrackError) throw err
      throw error('io')
    } finally {
      if (stagedPath && stagedFd !== undefined) {
        try {
          if (identify(lstatSync(stagedPath, { bigint: true })) === identify(fstatSync(stagedFd, { bigint: true }))) unlinkSync(stagedPath)
        } catch { /* never remove other files if the staging entry was replaced */ }
      }
      if (stagedFd !== undefined) closeSync(stagedFd)
      if (locked) this.writes.delete(lockKey)
      closeSync(track.sourceFd)
      closeSync(track.directoryFd)
    }
  }
}
