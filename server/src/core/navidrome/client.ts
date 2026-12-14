/**
 * Navidrome (Subsonic API) 客户端
 *
 * 认证：salt(8位[a-z0-9]) + token=md5(password+salt)（password 在前），走 query 参数。
 * 端点统一 GET {url}/rest/{endpoint}，解析 subsonic-response.status==='ok'。
 * ping 单独 5s 超时快速反馈连接状态，其余 30s。
 *
 * getAllSongs 走 artist→album→song 三级遍历（非 search3），大库较慢但全量。
 */
import crypto from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import needle from 'needle'
import { config } from '../config.js'
import { logger } from '../logger.js'
import { readLibrarySongs, type LibraryProgress } from '../library/reader.js'

export interface NavidromeSong {
  id: string
  title: string
  artist: string
  album: string
  coverArt?: string
  duration?: number
  suffix?: string
  genre?: string
  played?: string
  playCount?: number
  created?: string  // ISO 时间戳，加入曲库时间（首页「新歌推荐」用）
}

const CLIENT_NAME = 'navidrome-ai-playlist'
const API_VERSION = '1.16.1'

export type NavidromeConnection = Pick<typeof config.navidrome, 'url' | 'user' | 'password'>
export type NavidromeSongDetail = NavidromeSong & {
  path?: string
  year?: number
  size?: number
  bitRate?: number
  channels?: number
}

export type NavidromeLyrics =
  | { synced: boolean; lines: { start: number; value: string }[] }
  | { lrc: string }

const MAX_LYRIC_LINES = 4_000
const MAX_LYRIC_CHARS = 262_144

function structuredLyrics(value: unknown): NavidromeLyrics | null {
  if (!Array.isArray(value)) return null
  for (const item of value) {
    if (!Array.isArray(item?.line)) continue
    const lines: { start: number; value: string }[] = []
    let remaining = MAX_LYRIC_CHARS
    for (const line of item.line.slice(0, MAX_LYRIC_LINES)) {
      const text = typeof line?.value === 'string' ? line.value.trim() : ''
      if (!text) continue
      if (text.length > remaining) break
      remaining -= text.length
      const rawStart = line.start
      const start = typeof rawStart === 'string' && /^[+-]?\d+$/.test(rawStart) ? Number(rawStart) : rawStart
      lines.push({ start: Number.isSafeInteger(start) && start > 0 ? start : 0, value: text })
    }
    if (!lines.length) continue
    const synced = item.synced === true
    if (synced) lines.sort((a, b) => a.start - b.start)
    return { synced, lines }
  }
  return null
}

/** Allow LAN/Docker hosts and reverse proxy prefixes, not credentials or query strings in the URL. */
export function normalizeNavidromeUrl(value: string): string | null {
  const trimmed = value.trim()
  if (!/^https?:\/\/[^/]/i.test(trimmed) || /[\u0000-\u0020\u007f\s\\?#]/u.test(trimmed) || trimmed.split('/')[2]?.includes('@')) return null
  try {
    const url = new URL(trimmed)
    if (url.username || url.password) return null
    return url.href.replace(/\/+$/, '')
  } catch {
    return null
  }
}

function toSong(s: any): NavidromeSong {
  return {
    id: String(s.id ?? ''),
    title: typeof s.title === 'string' ? s.title : '',
    artist: typeof s.artist === 'string' ? s.artist : '',
    album: typeof s.album === 'string' ? s.album : '',
    coverArt: String(s.coverArt ?? '') || undefined,
    duration: typeof s.duration === 'number' ? s.duration : undefined,
    suffix: typeof s.suffix === 'string' ? s.suffix : undefined,
    playCount: typeof s.playCount === 'number' ? s.playCount : undefined,
    genre: typeof s.genre === 'string' ? s.genre : undefined,
    played: typeof s.played === 'string' ? s.played : undefined,
    created: typeof s.created === 'string' ? s.created : undefined,
  }
}

export class NavidromeClient {
  private readonly baseUrl: string
  private readonly user: string
  private readonly password: string
  readonly librarySourceKey: string

  constructor(connection: NavidromeConnection, private readonly request: typeof needle = needle) {
    this.baseUrl = normalizeNavidromeUrl(connection.url) ?? ''
    this.user = connection.user
    this.password = connection.password
    // Cache identity is server + account; never put password-derived data on disk.
    this.librarySourceKey = crypto.createHash('sha256').update(JSON.stringify([this.baseUrl, this.user])).digest('hex')
  }

  get configured(): boolean {
    return !!(this.baseUrl && this.user)
  }

  matches(connection: NavidromeConnection): boolean {
    return this.baseUrl === (normalizeNavidromeUrl(connection.url) ?? '') && this.user === connection.user && this.password === connection.password
  }

  private makeParams(extra: Record<string, string | string[]> = {}): Record<string, string | string[]> {
    const salt = crypto.randomBytes(4).toString('hex')
    const token = crypto.createHash('md5').update(this.password + salt, 'utf8').digest('hex')
    return {
      u: this.user,
      t: token,
      s: salt,
      v: API_VERSION,
      c: CLIENT_NAME,
      f: 'json',
      ...extra,
    }
  }

  /** GET 通用请求，返回 subsonic-response（status=ok），失败返回 null */
  private async get(endpoint: string, extra?: Record<string, string | string[]>, timeout = 30_000): Promise<any | null> {
    if (!this.configured) return null
    const url = `${this.baseUrl}/rest/${endpoint}`
    try {
      const resp = await this.request('get', url, this.makeParams(extra), {
        open_timeout: timeout,
        response_timeout: timeout,
        read_timeout: timeout,
        follow_max: 0,
      })
      const response = resp.body?.['subsonic-response']
      if (resp.statusCode === 200 && response?.status === 'ok') return response
      // Upstream errors or exceptions can contain request URLs or reflected credentials.
      logger.warn({ endpoint, statusCode: resp.statusCode }, '[navidrome] API error')
      return null
    } catch {
      logger.warn({ endpoint }, '[navidrome] request failed')
      return null
    }
  }

  async ping(): Promise<boolean> {
    const r = await this.get('ping', undefined, 5_000)
    return r !== null
  }

  async startScan(): Promise<boolean> {
    const r = await this.get('startScan')
    return r !== null
  }

  async getScanStatus(timeout = 30_000): Promise<{ scanning: boolean; count?: number; lastScan?: number }> {
    const r = await this.get('getScanStatus', undefined, timeout)
    if (typeof r?.scanStatus?.scanning !== 'boolean') throw new Error('Navidrome 扫描状态不可用')
    return r.scanStatus
  }

  async getArtists(): Promise<any[]> {
    const r = await this.get('getArtists')
    if (!r) throw new Error('Navidrome artist list unavailable')
    const artists: any[] = []
    for (const index of r.artists?.index ?? []) {
      for (const artist of index.artist ?? []) artists.push(artist)
    }
    return artists
  }

  async getArtist(artistId: string): Promise<any | null> {
    return this.get('getArtist', { id: artistId })
  }

  async getAlbum(albumId: string): Promise<any | null> {
    return this.get('getAlbum', { id: albumId })
  }

  /** Expose only known metadata fields, never the upstream envelope. */
  async getSong(songId: string): Promise<NavidromeSongDetail | null> {
    const r = await this.get('getSong', { id: songId })
    const s = r?.song
    if (!s || String(s.id ?? '') !== songId) return null
    return {
      ...toSong(s),
      path: typeof s.path === 'string' ? s.path : undefined,
      year: typeof s.year === 'number' ? s.year : undefined,
      size: typeof s.size === 'number' ? s.size : undefined,
      bitRate: typeof s.bitRate === 'number' ? s.bitRate : undefined,
      channels: typeof s.channels === 'number' ? s.channels : undefined,
    }
  }

  async getSongLyrics(songId: string, cachedSong?: NavidromeSong): Promise<NavidromeLyrics | null> {
    const data = await this.get('getLyricsBySongId', { id: songId })
    const structured = structuredLyrics(data?.lyricsList?.structuredLyrics)
    if (structured) return structured

    // Older Subsonic servers identify lyrics using the artist and title. Use only
    // metadata from this Navidrome connection, never browser-supplied match terms.
    const song = cachedSong?.id === songId && cachedSong.title ? cachedSong : await this.getSong(songId)
    if (typeof song?.title !== 'string' || !song.title.trim()) return { lrc: '' }
    const legacy = await this.get('getLyrics', { artist: typeof song.artist === 'string' ? song.artist : '', title: song.title })
    if (!legacy) return null
    return { lrc: typeof legacy.lyrics?.value === 'string' ? legacy.lyrics.value.slice(0, MAX_LYRIC_CHARS) : '' }
  }

  /** 全量歌曲：artist→album→song 三级遍历 */
  async getAllSongs(onProgress?: (progress: LibraryProgress) => void, signal?: AbortSignal): Promise<NavidromeSong[]> {
    let logged = -1
    const songs = await readLibrarySongs(this, (progress) => {
      onProgress?.(progress)
      if (progress.phase === 'songs' && progress.processedArtists % 20 === 0 && progress.processedArtists !== logged) {
        logged = progress.processedArtists
        logger.info({ done: progress.processedArtists, total: progress.totalArtists, songs: progress.songsRead }, '[navidrome] progress')
      }
    }, signal)
    logger.info({ count: songs.length }, '[navidrome] all songs fetched')
    return songs
  }

  async search3(query: string, count = 50): Promise<NavidromeSong[]> {
    const r = await this.get('search3', { query, songCount: String(count) })
    if (!r) return []
    return (r.searchResult3?.song ?? []).map(toSong)
  }

  async getPlaylists(): Promise<any[]> {
    const r = await this.get('getPlaylists')
    if (!r) return []
    return r.playlists?.playlist ?? []
  }

  async getPlaylist(playlistId: string): Promise<any | null> {
    return this.get('getPlaylist', { id: playlistId })
  }

  async deletePlaylist(playlistId: string): Promise<boolean> {
    const r = await this.get('deletePlaylist', { id: playlistId })
    return r !== null
  }

  /** 获取已收藏歌曲 id 集合（getStarred2 一次返回全部，供曲库歌曲页比对收藏状态） */
  async getStarredSongIds(): Promise<Set<string>> {
    const r = await this.get('getStarred2')
    const songs = r?.starred2?.song ?? []
    return new Set(songs.map((s: any) => String(s.id)))
  }

  /** 获取网络电台列表（广播电台功能用，Subsonic getInternetRadioStations） */
  async getInternetRadioStations(): Promise<{ id: string; name: string; streamUrl: string; homepageUrl?: string; coverArt?: string }[]> {
    const r = await this.get('getInternetRadioStations')
    if (!r) return []
    const stations = r.internetRadioStations?.internetRadioStation ?? []
    return stations.map((s: any) => ({
      id: String(s.id ?? ''),
      name: String(s.name ?? ''),
      streamUrl: String(s.streamUrl ?? ''),
      homepageUrl: s.homePageUrl ? String(s.homePageUrl) : undefined, // Subsonic 原始字段 homePageUrl(大写P)
      coverArt: s.coverArt ? String(s.coverArt) : undefined,
    })).filter((s: any) => s.streamUrl)
  }

  /** 创建网络电台（Subsonic createInternetRadioStation）。
   *  Subsonic 该接口不支持封面图参数，coverArt 无法通过 API 设置（Navidrome 后台可单独维护）。 */
  async createInternetRadioStation(streamUrl: string, name: string, homepageUrl?: string): Promise<boolean> {
    if (!streamUrl || !name) return false
    const extra: Record<string, string> = { streamUrl, name }
    if (homepageUrl) extra.homepageUrl = homepageUrl
    const r = await this.get('createInternetRadioStation', extra)
    return r !== null
  }

  /** 收藏歌曲 */
  async starSong(songId: string): Promise<boolean> {
    const r = await this.get('star', { id: songId })
    return r !== null
  }

  /** 取消收藏歌曲 */
  async unstarSong(songId: string): Promise<boolean> {
    const r = await this.get('unstar', { id: songId })
    return r !== null
  }

  /** 更新歌单：加歌(songIds)/改名(name)/改描述(comment)，可任意组合。
   *  走原生 fetch + URLSearchParams.append 重复 songIdToAdd：needle 在该 Navidrome 实例上
   *  对 updatePlaylist 会挂起（HTTP 层兼容问题），fetch 无此问题。 */
  async updatePlaylist(playlistId: string, opts: { songIds?: string[]; name?: string; comment?: string }): Promise<boolean> {
    const { songIds = [], name, comment } = opts
    if (!songIds.length && !name && !comment) return true
    if (!this.configured) return false
    const params = new URLSearchParams(this.makeParams({ playlistId }) as Record<string, string>)
    songIds.forEach((id) => params.append('songIdToAdd', id))
    if (name) params.set('name', name)
    if (comment !== undefined) params.set('comment', comment)
    const url = `${this.baseUrl}/rest/updatePlaylist?${params.toString()}`
    try {
      const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, redirect: 'error', signal: AbortSignal.timeout(30_000) })
      const data = (await r.json().catch(() => null)) as any
      if (r.ok && data?.['subsonic-response']?.status === 'ok') return true
      logger.warn({ statusCode: r.status }, '[navidrome] updatePlaylist API error')
      return false
    } catch {
      logger.warn('[navidrome] updatePlaylist failed')
      return false
    }
  }

  /** 从歌单移除单曲（Subsonic updatePlaylist 的 songIndexToRemove，按 0-based 索引） */
  async removePlaylistSong(playlistId: string, index: number): Promise<boolean> {
    if (!this.configured) return false
    const params = new URLSearchParams(this.makeParams({ playlistId }) as Record<string, string>)
    params.append('songIndexToRemove', String(index))
    const url = `${this.baseUrl}/rest/updatePlaylist?${params.toString()}`
    try {
      const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, redirect: 'error', signal: AbortSignal.timeout(30_000) })
      const data = (await r.json().catch(() => null)) as any
      if (r.ok && data?.['subsonic-response']?.status === 'ok') return true
      logger.warn({ statusCode: r.status }, '[navidrome] removePlaylistSong API error')
      return false
    } catch {
      logger.warn('[navidrome] removePlaylistSong failed')
      return false
    }
  }

  /**
   * 创建歌单。coverData 非空时走 POST multipart（字段名 coverArt），认证参数走 query string。
   * 创建后若 songIds/desc 非空，走 updatePlaylist 加歌 + 设 comment（Subsonic 创建接口无 desc 字段；
   * 加歌必须走 updatePlaylist，createPlaylist 内联 songId 在本实例不持久化）。
   * 返回 playlistId。
   */
  async createPlaylist(name: string, songIds: string[] = [], coverData?: Buffer, desc?: string): Promise<string | null> {
    if (!this.configured) return null
    const url = `${this.baseUrl}/rest/createPlaylist`
    const params = this.makeParams({ name })
    let playlistId: string | null = null
    try {
      if (coverData) {
        // multipart：认证参数拼到 URL query string，封面走 multipart 字段 coverArt
        const qs = new URLSearchParams(
          Object.fromEntries(Object.entries(params).map(([k, v]) => [k, Array.isArray(v) ? v.join(',') : String(v)])),
        ).toString()
        const resp = await this.request(
          'post',
          `${url}?${qs}`,
          { coverArt: { file: 'cover.jpg', content_type: 'image/jpeg', buffer: coverData } },
          {
            multipart: true,
            response_timeout: 30_000,
            read_timeout: 30_000,
            follow_max: 0,
          },
        )
        const response = resp.body?.['subsonic-response']
        if (resp.statusCode !== 200 || response?.status !== 'ok') {
          logger.warn({ statusCode: resp.statusCode }, '[navidrome] createPlaylist with cover failed')
          return null
        }
        playlistId = response.playlist?.id ? String(response.playlist.id) : null
      } else {
        const r = await this.get('createPlaylist', { name })
        if (!r) return null
        playlistId = r.playlist?.id ? String(r.playlist.id) : null
      }
    } catch {
      logger.warn('[navidrome] createPlaylist failed')
      return null
    }
    // 加歌 + 设描述（comment），走 fetch 版 updatePlaylist（needle 对 updatePlaylist 会挂起）
    if (playlistId && (songIds.length || desc)) await this.updatePlaylist(playlistId, { songIds, comment: desc })
    return playlistId
  }

  async getCoverArt(coverId: string, size = 300): Promise<{ bytes: Buffer; mimeType: string } | null> {
    if (!this.configured) return null
    const url = `${this.baseUrl}/rest/getCoverArt`
    try {
      const resp = await this.request('get', url, this.makeParams({ id: coverId, size: String(size) }), {
        response_timeout: 15_000,
        read_timeout: 15_000,
        follow_max: 0,
      })
      const bytes = resp.body
      if (resp.statusCode !== 200 || !Buffer.isBuffer(bytes)) return null
      // Use only supported raster images; an error/HTML response is not cover art.
      if (bytes.subarray(0, 3).toString('hex') === 'ffd8ff') return { bytes, mimeType: 'image/jpeg' }
      if (bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return { bytes, mimeType: 'image/png' }
      if (/^GIF8[79]a$/.test(bytes.toString('ascii', 0, 6))) return { bytes, mimeType: 'image/gif' }
      if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return { bytes, mimeType: 'image/webp' }
      return null
    } catch {
      return null
    }
  }

  /**
   * 构造带鉴权的 stream 直链 URL（仅服务端 fetch 用，凭据不暴露给浏览器）。
   * subsonic stream 端点直接返回音频二进制，不走 subsonic-response 包装。
   */
  streamUrl(songId: string, raw = false): string {
    const url = `${this.baseUrl}/rest/stream`
    const params = new URLSearchParams()
    for (const [k, v] of Object.entries(this.makeParams({ id: songId, ...(raw ? { format: 'raw' } : {}) }))) {
      params.set(k, Array.isArray(v) ? String(v[0]) : String(v))
    }
    return `${url}?${params.toString()}`
  }

  /** 供 Phase 2 刮削用：触发扫描并轮询直到完成或超时 */
  async startScanAndWait(maxWaitMs = 120_000, pollIntervalMs = 3_000, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted()
    if (!this.configured) throw new Error('未配置 Navidrome，无法扫描')
    if (!await this.startScan()) throw new Error('Navidrome 未能启动扫描')
    await this.waitForScan(maxWaitMs, pollIntervalMs, signal)
  }

  /** Verify completion only after a successful startScan response. */
  async waitForScan(maxWaitMs = 120_000, pollIntervalMs = 3_000, signal?: AbortSignal): Promise<void> {
    const deadline = Date.now() + maxWaitMs
    for (let remaining = deadline - Date.now(); remaining > 0; remaining = deadline - Date.now()) {
      signal?.throwIfAborted()
      const { scanning } = await this.getScanStatus(Math.min(remaining, 30_000))
      signal?.throwIfAborted()
      if (!scanning && Date.now() <= deadline) return
      const pause = Math.min(pollIntervalMs, deadline - Date.now())
      if (pause > 0) await delay(pause, undefined, { signal })
    }
    throw new Error('等待 Navidrome 扫描完成超时')
  }
}

// The live binding gives each new operation the current connection. Long-running
// operations should capture one instance before their first await.
export let navidromeClient = new NavidromeClient(config.navidrome)

export function activateNavidromeConnection(connection: NavidromeConnection): boolean {
  if (navidromeClient.matches(connection)) return false
  navidromeClient = new NavidromeClient(connection)
  return true
}
