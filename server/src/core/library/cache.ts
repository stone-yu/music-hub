/**
 * Navidrome 曲库缓存 + 持久化
 *
 * 内存和磁盘快照均绑定到曲库来源；旧连接的异步刷新不能写回新连接的缓存。
 * CACHE_TTL=600s 懒加载；单连接同时只运行一次刷新。
 * scanFirst=true 先 startScan 轮询再 getAllSongs（刮削/手动刷新用）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { DATA_DIR } from '../config.js'
import { logger } from '../logger.js'
import { navidromeClient, type NavidromeSong } from '../navidrome/client.js'
import { libMatchKey } from './match.js'
import type { LibraryProgress } from './reader.js'

const CACHE_FILE = path.join(DATA_DIR, 'library_cache.json')
const CACHE_TTL = 600_000 // 10 分钟

interface CacheState {
  songs: NavidromeSong[]
  lastUpdate: number
  loading: boolean
  progress: LibraryProgress | null
  abort: AbortController
}

function emptyState(): CacheState {
  return { songs: [], lastUpdate: 0, loading: false, progress: null, abort: new AbortController() }
}

let state = emptyState()
let closing = false
const snapshotListeners = new Set<(songs: readonly NavidromeSong[]) => void>()

function publishSnapshot(): void {
  for (const listener of snapshotListeners) {
    try { listener(state.songs) } catch { logger.warn('[library] snapshot listener failed') }
  }
}

function loadFromDisk(): void {
  try {
    if (!fs.existsSync(CACHE_FILE)) return
    const raw = fs.readFileSync(CACHE_FILE, 'utf8')
    const data = JSON.parse(raw) as { source_key?: string; songs: NavidromeSong[]; last_update?: number }
    // A legacy snapshot has no proven owner and must never be served.
    if (data.source_key !== navidromeClient.librarySourceKey) return
    state.songs = (data.songs ?? []).map((s) => ({
      id: String(s.id ?? ''),
      title: s.title ?? '',
      artist: s.artist ?? '',
      album: s.album ?? '',
      coverArt: s.coverArt ? String(s.coverArt) : undefined,
      duration: typeof s.duration === 'number' ? s.duration : undefined,
      suffix: typeof s.suffix === 'string' ? s.suffix : undefined,
      playCount: typeof s.playCount === 'number' ? s.playCount : undefined,
      genre: typeof s.genre === 'string' ? s.genre : undefined,
      played: typeof s.played === 'string' ? s.played : undefined,
      created: typeof s.created === 'string' ? s.created : undefined,
    }))
    state.lastUpdate = data.last_update ?? 0
    logger.info(
      { count: state.songs.length, at: state.lastUpdate ? new Date(state.lastUpdate).toISOString() : 'never' },
      '[library] snapshot loaded from disk',
    )
  } catch (err) {
    logger.warn({ err: (err as Error).message }, '[library] load snapshot failed')
  }
}

function saveToDisk(state: CacheState, sourceKey: string): void {
  try {
    fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true })
    const payload = {
      source_key: sourceKey,
      songs: state.songs.map((s) => ({ id: s.id, title: s.title, artist: s.artist, album: s.album, coverArt: s.coverArt, duration: s.duration, suffix: s.suffix, playCount: s.playCount, created: s.created, played: s.played, genre: s.genre })),
      last_update: state.lastUpdate,
    }
    const tmp = `${CACHE_FILE}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(payload), 'utf8')
    fs.renameSync(tmp, CACHE_FILE)
  } catch (err) {
    logger.warn({ err: (err as Error).message }, '[library] save snapshot failed')
  }
}

/** 刷新曲库。scanFirst=true 先触发 Navidrome 扫描并等待完成。loading 守卫防重入。 */
function refresh(scanFirst: boolean): void {
  const active = state
  const client = navidromeClient
  if (closing || active.loading || !client.configured) return
  const signal = active.abort.signal
  active.loading = true
  active.progress = { phase: scanFirst ? 'scan' : 'artists', processedArtists: 0, totalArtists: 0, songsRead: 0 }
  void (async () => {
    try {
      if (scanFirst) {
        logger.info('[library] scan-first: triggering Navidrome scan then reload')
        await client.startScanAndWait(120_000, 3_000, signal)
      }
      signal.throwIfAborted()
      logger.info('[library] refreshing songs...')
      const songs = await client.getAllSongs((progress) => { active.progress = progress }, signal)
      if (signal.aborted || state !== active || navidromeClient !== client) return
      active.songs = songs
      active.lastUpdate = Date.now()
      saveToDisk(active, client.librarySourceKey)
      publishSnapshot()
      logger.info({ count: songs.length }, '[library] refreshed')
    } catch {
      if (!signal.aborted) logger.error('[library] refresh failed')
    } finally {
      active.loading = false
      active.progress = null
    }
  })()
}

export const library = {
  init(): void {
    loadFromDisk()
    refresh(false)
  },

  onSnapshot(listener: (songs: readonly NavidromeSong[]) => void): () => void {
    snapshotListeners.add(listener)
    return () => { snapshotListeners.delete(listener) }
  },

  mappingsChanged(): void { publishSnapshot() },

  stop(): void {
    closing = true
    state.abort.abort()
    snapshotListeners.clear()
  },

  /** Forget even password-only changes, while an old in-flight refresh winds down. */
  connectionChanged(): void {
    state.abort.abort()
    state = emptyState()
    publishSnapshot()
    try {
      fs.rmSync(CACHE_FILE, { force: true })
    } catch {
      logger.warn('[library] could not remove old snapshot')
    }
    refresh(false)
  },

  /** 获取歌曲列表（TTL 懒加载，过期触发后台刷新） */
  getSongs(): NavidromeSong[] {
    if (Date.now() - state.lastUpdate > CACHE_TTL) refresh(false)
    return state.songs
  },

  /** Playback can inspect a snapshot without triggering refresh or scraper warming. */
  peekSong(id: string): NavidromeSong | undefined {
    return state.songs.find((song) => song.id === id)
  },

  /** 主动刷新，scanFirst=true 先扫描 */
  refresh(scanFirst = false): void {
    refresh(scanFirst)
  },

  /** {matchKey: song} 索引，首个胜出（重复 key 不覆盖） */
  getIndex(): Map<string, NavidromeSong> {
    const idx = new Map<string, NavidromeSong>()
    for (const s of state.songs) {
      const k = libMatchKey(s.title, s.artist)
      if (!idx.has(k)) idx.set(k, s)
    }
    return idx
  },

  getStatus(): { connected: boolean; size: number; loading: boolean; everLoaded: boolean; progress: LibraryProgress | null } {
    return {
      connected: false, // 由路由层调 ping() 实时填
      size: state.songs.length,
      loading: state.loading,
      everLoaded: state.lastUpdate > 0,
      progress: state.progress ? { ...state.progress } : null,
    }
  },

  get lastUpdate(): number {
    return state.lastUpdate
  },
}
