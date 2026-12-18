import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import YAML from 'yaml'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
export const ROOT_DIR = path.resolve(__dirname, '../../..')
const dataDirOverride = process.env.DATA_DIR || process.env.RO_DATA_DIR

function readLocalVolumes(): { dataDir: string; musicDir: string } | undefined {
  const explicit = process.env.RO_VOLUMES_FILE
  // Deployments that supply roots (including Docker) don't pick up a local file implicitly.
  if (!explicit && (dataDirOverride || process.env.RO_MUSIC_DIR)) return
  const filename = path.resolve(explicit || path.join(ROOT_DIR, 'volumes.yaml'))
  let raw: string
  try {
    raw = fs.readFileSync(filename, 'utf8')
  } catch (err) {
    if (!explicit && errorCode(err) === 'ENOENT') return
    throw err
  }
  const value: unknown = YAML.parse(raw)
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some(key => key !== 'dataDir' && key !== 'musicDir')) {
    throw new Error('volumes.yaml must contain dataDir and musicDir')
  }
  const { dataDir, musicDir } = value as Record<string, unknown>
  const valid = (dir: unknown): dir is string => typeof dir === 'string' && !!dir.trim() && !/[\x00-\x1f\x7f]/.test(dir)
  if (!valid(dataDir) || !valid(musicDir)) throw new Error('volumes.yaml must contain non-empty dataDir and musicDir paths')
  const base = path.dirname(filename)
  return { dataDir: path.resolve(base, dataDir.trim()), musicDir: path.resolve(base, musicDir.trim()) }
}

const localVolumes = readLocalVolumes()
export const DATA_DIR = path.resolve(dataDirOverride || localVolumes?.dataDir || path.join(ROOT_DIR, 'data'))
export const CONFIG_DIR = path.resolve(process.env.CONFIG_DIR || process.env.RO_CONFIG_DIR || path.join(localVolumes ? DATA_DIR : ROOT_DIR, 'config'))
export const MUSIC_DIR = path.resolve(process.env.RO_MUSIC_DIR || localVolumes?.musicDir || DATA_DIR)

export interface ScrapeTarget {
  id: string
  name: string
  dir: string
}

export interface LibraryMapping {
  remoteDir: string
  localDir: string
}

export interface RoConfig {
  server: { host: string; port: number }
  auth: {
    enabled: boolean
    apiKey: string
    speakerKeyHash?: string
    webLogin: { username: string; password: string }
  }
  download: {
    dir: string
    concurrency: number
    defaultQuality: 'flac24bit' | 'flac' | '320k' | '128k'
    nameTemplate: string
    embedCover: boolean
    embedLyric: boolean
    coverSize: number
  }
  sources: { dir: string; hotReload: boolean }
  navidrome: { url: string; user: string; password: string; musicDir: string }
  scrape: {
    enabled: boolean
    autoOnDownload: boolean
    targetDir: string
    targetDirs?: ScrapeTarget[]
    defaultTargetId?: string
    libraryRemoteDir: string
    libraryLocalDir: string
    libraryMappings?: LibraryMapping[]
  }
  rateLimit: { enabled: boolean; windowMs: number; max: number }
  smokeTest: {
    enabled: boolean
    cron: string
    keyword: string
    checkLyric: boolean
    checkPic: boolean
    alertThreshold: number
    alert: {
      bark: { enabled: boolean; serverUrl: string; deviceKey: string }
      serverChan: { enabled: boolean; sendKey: string }
    }
  }
  log: { level: string }
}

const explicitConfigPath = process.env.CONFIG_PATH || process.env.RO_CONFIG
const CONFIG_PATH = path.resolve(explicitConfigPath || path.join(CONFIG_DIR, 'config.yaml'))

export class DataPathError extends Error {}

function childPath(base: string, input: string): string {
  if (!input || input.includes('\0') || (path.sep !== '\\' && (input.includes('\\') || /^[a-z]:/i.test(input))) || input.split(/[\\/]/).includes('..')) {
    throw new DataPathError('路径必须是指定目录下的安全子路径，不能包含 ..')
  }
  const candidate = path.resolve(base, input)
  const relative = path.relative(base, candidate)
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new DataPathError('路径必须是指定目录下的安全子路径（不能是根目录）')
  }
  return candidate
}

function musicSubdirectory(input: string): string {
  const value = input.trim()
  return value ? childPath(MUSIC_DIR, value) : ''
}

function errorCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException)?.code
}

async function statIfPresent(filename: string): Promise<fs.Stats | undefined> {
  try {
    return await fs.promises.lstat(filename)
  } catch (err) {
    if (errorCode(err) !== 'ENOENT') throw err
  }
}

async function checkDirectories(directory: string, create: boolean): Promise<boolean> {
  if (create) await fs.promises.mkdir(MUSIC_DIR, { recursive: true })
  const rel = path.relative(MUSIC_DIR, directory)
  const parts = rel ? rel.split(path.sep) : []
  let cursor = MUSIC_DIR
  for (let i = -1; i < parts.length; i++) {
    if (i >= 0) cursor = path.join(cursor, parts[i]!)
    let stat = await statIfPresent(cursor)
    if (!stat && create && i >= 0) {
      try {
        await fs.promises.mkdir(cursor)
      } catch (err) {
        if (errorCode(err) !== 'EEXIST') throw err
      }
      stat = await statIfPresent(cursor)
    }
    if (!stat) return false
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new DataPathError('目录路径不能包含符号链接或非目录项')
    }
  }
  return true
}

/** Resolve a strict music-root child. A blank config stays blank; missing directories are allowed unless creation fails. */
export async function resolveMusicSubdirectory(input: string, opts: { create?: boolean } = {}): Promise<string> {
  const directory = musicSubdirectory(input)
  if (!directory) return ''
  const exists = await checkDirectories(directory, !!opts.create)
  if (opts.create && !exists) throw new DataPathError('无法创建目录')
  return directory
}

/** Resolve a regular file below a configured music subdirectory. Never follow symlinks, including the final entry. */
export async function resolveFileInDirectory(directory: string, input: string, opts: { mustExist?: boolean } = {}): Promise<string> {
  const base = musicSubdirectory(directory)
  if (!base) throw new DataPathError('未配置文件所在目录')
  const filename = childPath(base, input)
  const exists = await checkDirectories(path.dirname(filename), false)
  const stat = exists ? await statIfPresent(filename) : undefined
  if (stat && (!stat.isFile() || stat.isSymbolicLink())) throw new DataPathError('文件路径不是普通文件或包含符号链接')
  if (!stat && opts.mustExist !== false) throw new DataPathError('文件不存在')
  return filename
}

function legacyPath(input: unknown, root: string): string {
  if (typeof input !== 'string' || !input.trim()) return ''
  const value = input.trim()
  try {
    if (path.isAbsolute(value)) {
      try { return childPath(root, value) } catch {
        for (const previous of new Set([DATA_DIR, path.join(ROOT_DIR, 'data'), '/app/data'])) {
          try { return childPath(root, path.relative(previous, childPath(previous, value))) } catch { /* not this root */ }
        }
        return ''
      }
    }
    // Previous YAML paths were relative to the project root, normally written as data/<name>.
    return childPath(root, value.replace(/^(?:\.\/)?data(?:\/|$)/, ''))
  } catch {
    // Never use an invalid legacy path; leave the saved value intact until explicitly reset.
    return ''
  }
}

export function validScrapeTargetId(id: unknown): id is string {
  return typeof id === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(id)
}

function checkedDirectory(dir: unknown, resolve: (input: string) => string): string {
  if (typeof dir !== 'string' || dir.length > 1024 || /[\x00-\x1f\x7f]/.test(dir)) throw new DataPathError('请输入有效的目录')
  const resolved = resolve(dir)
  if (!resolved) throw new DataPathError('目录不能为空')
  return resolved
}

function normalizeTargets(input: unknown, resolve: (dir: string) => string): ScrapeTarget[] {
  if (!Array.isArray(input) || input.length > 100) throw new DataPathError('最多可以配置 100 个整理目录')
  const ids = new Set<string>()
  const dirs = new Set<string>()
  return input.map((row) => {
    if (!validScrapeTargetId(row?.id) || ids.has(row.id)) throw new DataPathError('整理目录 ID 无效或重复')
    const name = typeof row.name === 'string' ? row.name.trim() : ''
    if (!name || name.length > 100 || /[\x00-\x1f\x7f]/.test(name)) throw new DataPathError('请输入有效的整理目录名称')
    const dir = checkedDirectory(row.dir, resolve)
    if (dirs.has(dir)) throw new DataPathError('整理目录不能重复')
    ids.add(row.id)
    dirs.add(dir)
    return { id: row.id, name, dir }
  })
}

function normalizeMappings(input: unknown, resolve: (dir: string) => string): LibraryMapping[] {
  if (!Array.isArray(input) || input.length > 100) throw new DataPathError('最多可以配置 100 个曲库映射')
  const remoteDirs = new Set<string>()
  const localDirs = new Set<string>()
  return input.map((row) => {
    const rawRemote: string = typeof row?.remoteDir === 'string' ? row.remoteDir.trim() : ''
    const parts = rawRemote.split('/').filter(Boolean)
    if (!rawRemote.startsWith('/') && parts[0] === '.') parts.shift()
    if (!rawRemote || rawRemote.length > 1024 || /[\x00-\x1f\x7f\\:]/.test(rawRemote) || parts.some(part => part === '.' || part === '..')) {
      throw new DataPathError('请输入有效的 Navidrome 曲库路径前缀')
    }
    const remoteDir = path.posix.normalize(rawRemote).replace(/\/$/, '') || '/'
    const localDir = checkedDirectory(row.localDir, resolve)
    if (remoteDirs.has(remoteDir) || localDirs.has(localDir)) throw new DataPathError('曲库映射的远端或本地路径不能重复')
    remoteDirs.add(remoteDir)
    localDirs.add(localDir)
    return { remoteDir, localDir }
  })
}

function applyEnvOverrides(cfg: RoConfig): void {
  if (process.env.PORT || process.env.RO_SERVER_PORT) cfg.server.port = Number(process.env.PORT || process.env.RO_SERVER_PORT)
  if (process.env.HOST || process.env.RO_SERVER_HOST) cfg.server.host = process.env.HOST || process.env.RO_SERVER_HOST || ''
  if (process.env.RO_AUTH_APIKEY) cfg.auth.apiKey = process.env.RO_AUTH_APIKEY
  if (process.env.RO_LOG_LEVEL) cfg.log.level = process.env.RO_LOG_LEVEL
  if (process.env.LOGIN_PASSWORD) cfg.auth.webLogin.password = process.env.LOGIN_PASSWORD
  // Old shipped YAML contained a placeholder connection. Never use it.
  if (cfg.navidrome.url === 'http://your-navidrome:4533/' || cfg.navidrome.url === 'http://your-navidrome:4533') {
    cfg.navidrome.url = ''
    if (cfg.navidrome.user === 'admin') cfg.navidrome.user = ''
  }
}

function readSavedConfig(): RoConfig {
  let raw: string
  try {
    raw = fs.readFileSync(CONFIG_PATH, 'utf8')
  } catch (err) {
    if (explicitConfigPath || errorCode(err) !== 'ENOENT') throw err
    if (process.env.NODE_ENV === 'production' && !process.env.LOGIN_PASSWORD?.trim()) {
      throw new Error('No config.yaml found. Set LOGIN_PASSWORD for first startup or mount a config.yaml with your login password.')
    }
    // A fresh bind mount hides the image's config directory, but not the template.
    raw = fs.readFileSync(path.join(ROOT_DIR, 'config.example.yaml'), 'utf8')
  }
  return YAML.parse(raw) as RoConfig
}

function runtimeConfig(saved: RoConfig): RoConfig {
  const cfg = structuredClone(saved)
  cfg.navidrome ??= { url: '', user: '', password: '', musicDir: '' }
  cfg.scrape ??= { enabled: false, autoOnDownload: false, targetDir: '', libraryRemoteDir: '', libraryLocalDir: '' }
  applyEnvOverrides(cfg)
  const savedMusicPath = (input: unknown) => legacyPath(input, MUSIC_DIR)
  cfg.download.dir = savedMusicPath(cfg.download.dir)
  cfg.scrape.targetDir = savedMusicPath(cfg.scrape.targetDir)
  cfg.scrape.libraryLocalDir = savedMusicPath(cfg.scrape.libraryLocalDir)
  cfg.scrape.libraryRemoteDir = typeof cfg.scrape.libraryRemoteDir === 'string' ? cfg.scrape.libraryRemoteDir.trim() : ''
  // Invalid hand-edited arrays are never used, and are not rewritten by unrelated settings changes.
  try { cfg.scrape.targetDirs = normalizeTargets(cfg.scrape.targetDirs ?? [], savedMusicPath) } catch { cfg.scrape.targetDirs = [] }
  if (!cfg.scrape.targetDirs.some((target) => target.id === cfg.scrape.defaultTargetId)) cfg.scrape.defaultTargetId = ''
  if (Object.hasOwn(cfg.scrape, 'libraryMappings')) {
    try { cfg.scrape.libraryMappings = normalizeMappings(cfg.scrape.libraryMappings, savedMusicPath) } catch { cfg.scrape.libraryMappings = [] }
  }
  if (!cfg.sources.dir) {
    cfg.sources.dir = path.join(DATA_DIR, 'sources')
  } else if (path.isAbsolute(cfg.sources.dir) || /^(?:\.\/)?data\//.test(cfg.sources.dir)) {
    cfg.sources.dir = legacyPath(cfg.sources.dir, DATA_DIR) || path.resolve(ROOT_DIR, cfg.sources.dir)
  } else {
    cfg.sources.dir = path.resolve(ROOT_DIR, cfg.sources.dir)
  }
  cfg.navidrome.musicDir = cfg.navidrome.musicDir ? path.resolve(ROOT_DIR, cfg.navidrome.musicDir) : ''
  return cfg
}

export function loadConfig(): RoConfig {
  return runtimeConfig(readSavedConfig())
}

function saveConfig(cfg: RoConfig): void {
  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true })
  const temp = path.join(path.dirname(CONFIG_PATH), `.${path.basename(CONFIG_PATH)}.${randomUUID()}.tmp`)
  try {
    fs.writeFileSync(temp, YAML.stringify(cfg), { encoding: 'utf8', mode: 0o600, flag: 'wx', flush: true })
    fs.renameSync(temp, CONFIG_PATH)
  } finally {
    fs.rmSync(temp, { force: true })
  }
}

let savedConfig = readSavedConfig()
export const config = runtimeConfig(savedConfig)

type DeepPartial<T> = { [P in keyof T]?: T[P] extends object ? DeepPartial<T[P]> : T[P] }

function storedMusicPath(input: string): string {
  const resolved = musicSubdirectory(input)
  if (!resolved) return ''
  // An absolute music path distinguishes new split-layout settings from old data/ paths.
  if (MUSIC_DIR !== DATA_DIR) return resolved
  // Preserve the native layout's existing portable format.
  return `data/${path.relative(DATA_DIR, resolved).split(path.sep).join('/')}`
}

/** Persist only the supplied changes, then publish the next runtime snapshot. Validate filesystem paths asynchronously before calling. */
export function patchConfig(patch: DeepPartial<RoConfig>): RoConfig {
  const update = structuredClone(patch)
  if (update.auth?.apiKey !== undefined) update.auth.speakerKeyHash = ''
  if (update.download?.dir !== undefined) update.download.dir = storedMusicPath(update.download.dir)
  if (update.scrape?.targetDir !== undefined) update.scrape.targetDir = storedMusicPath(update.scrape.targetDir)
  if (update.scrape?.libraryLocalDir !== undefined) update.scrape.libraryLocalDir = storedMusicPath(update.scrape.libraryLocalDir)
  if (update.scrape?.targetDirs !== undefined) update.scrape.targetDirs = normalizeTargets(update.scrape.targetDirs, storedMusicPath)
  if (update.scrape?.libraryMappings !== undefined) update.scrape.libraryMappings = normalizeMappings(update.scrape.libraryMappings, storedMusicPath)
  const nextSaved = structuredClone(savedConfig)
  // Clear the legacy URL/user placeholder pair before changing either one so a new URL
  // does not accidentally activate the old example username.
  if (update.navidrome && (nextSaved.navidrome?.url === 'http://your-navidrome:4533/' || nextSaved.navidrome?.url === 'http://your-navidrome:4533')) {
    nextSaved.navidrome.url = ''
    if (nextSaved.navidrome.user === 'admin') nextSaved.navidrome.user = ''
  }
  deepMerge(nextSaved as unknown as Record<string, unknown>, update as Record<string, unknown>)
  const nextRuntime = runtimeConfig(nextSaved)
  if (update.scrape?.targetDirs !== undefined || update.scrape?.defaultTargetId !== undefined) {
    const defaultId = update.scrape.defaultTargetId ?? config.scrape.defaultTargetId ?? ''
    if (defaultId && !nextRuntime.scrape.targetDirs?.some((target) => target.id === defaultId)) {
      throw new DataPathError('默认整理目录必须是已配置的目录 ID')
    }
  }
  saveConfig(nextSaved)
  savedConfig = nextSaved
  Object.assign(config, nextRuntime)
  return config
}

function deepMerge(target: Record<string, unknown>, patch: Record<string, unknown>): void {
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined || k === '__proto__' || k === 'constructor' || k === 'prototype') continue
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
      if (typeof target[k] !== 'object' || target[k] === null) target[k] = {}
      deepMerge(target[k] as Record<string, unknown>, v as Record<string, unknown>)
    } else {
      target[k] = v
    }
  }
}
