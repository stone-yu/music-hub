/**
 * Navidrome 曲库 + AI 歌单路由
 *   GET  /api/v1/navidrome/status                         连接/库大小/加载状态
 *   GET  /api/v1/navidrome/stats                          曲库统计 + 歌单列表（只读）
 *   GET  /api/v1/navidrome/songs                          曲库歌曲列表（含封面/时长/格式）
 *   GET  /api/v1/navidrome/songs/:id                      歌曲详情（只读 Navidrome）
 *   GET  /api/v1/navidrome/songs/:id/lyrics               播放歌词（只读 Navidrome）
 *   GET  /api/v1/navidrome/playlist/:id                   歌单详情（含内含歌曲）
 *   GET  /api/v1/navidrome/cover/:id                      封面图代理（凭据不暴露给浏览器）
 *   GET  /api/v1/navidrome/stream/:id                     流式播放代理
 *   POST /api/v1/navidrome/library/refresh?scan_first=    触发刷新（可选先扫描）
 *   POST /api/v1/navidrome/match                          搜歌→匹配库→matched/unmatched
 *   POST /api/v1/navidrome/match/songs                    按歌曲列表逐首匹配（保留 index 对应表格行）
 *   POST /api/v1/navidrome/playlist/create                用 Navidrome 库内歌曲 ID 创建歌单（不带封面，降级用自动封面）
 *   POST /api/v1/navidrome/playlist/update?id=            更新歌单元信息（改名 name / 改描述 desc）
 *   POST /api/v1/navidrome/playlist/:id/remove            从歌单移除单曲（body: song_id）
 *   DELETE /api/v1/navidrome/playlist/:id                  删除歌单
 *   GET  /api/v1/navidrome/starred                         已收藏歌曲 id 列表
 *   POST /api/v1/navidrome/star/:id                        收藏歌曲
 *   POST /api/v1/navidrome/unstar/:id                      取消收藏歌曲
 */
import type { FastifyInstance } from 'fastify'
import { proxyMediaStream } from '../core/media-stream.js'
import { navidromeClient } from '../core/navidrome/client.js'
import { library } from '../core/library/cache.js'
import { matchSongs, matchOne, type MatchInput } from '../core/library/match.js'
import { searchService, isPlatform, ALL_PLATFORMS, type Platform } from '../core/search/index.js'
import type { MusicInfo } from '../core/adapters/common.js'

interface RefreshQuery {
  scan_first?: string
}

interface MatchBody {
  keyword?: string
  platforms?: string[]
  quality?: string
}

interface CreatePlaylistBody {
  name?: string
  song_ids?: string[]
  desc?: string
}

interface UpdatePlaylistBody {
  name?: string
  desc?: string
}

interface RemoveSongBody {
  song_id?: string
}

function toMatchInput(list: MusicInfo[], platform: Platform): MatchInput[] {
  return list.map((s) => ({ title: s.name, artist: s.singer, source: platform }))
}

const connectionChanged = { error: '连接配置已变更，请重试' }
const noNavidrome = { error: '未配置 Navidrome 连接' }
const invalidSongId = { error: '歌曲 ID 无效' }
const validSongId = (id: string) => id.length <= 256 && !!id.trim() && !/[\u0000-\u001f\u007f]/u.test(id)
const videoSuffix = /^(?:mp4|m4v|webm|mov|mkv|ogv|avi)$/i

export async function navidromeRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/v1/navidrome/status', async (_req, reply) => {
    const client = navidromeClient
    const connected = await client.ping()
    if (client !== navidromeClient) return reply.code(409).send(connectionChanged)
    const st = library.getStatus()
    return {
      connected,
      librarySize: st.size,
      libraryLoading: st.loading,
      libraryProgress: st.progress,
      everLoaded: st.everLoaded,
      lastUpdate: library.lastUpdate,
    }
  })

  // 曲库统计：歌曲数/艺术家数/专辑数 + Navidrome 歌单列表（只读）
  app.get('/api/v1/navidrome/stats', async (_req, reply) => {
    const client = navidromeClient
    const songs = library.getSongs()
    const artists = new Set(songs.map((s) => s.artist))
    const albums = new Set(songs.map((s) => s.album).filter(Boolean))
    let playlists: any[] = []
    try { playlists = await client.getPlaylists() } catch { /* best-effort */ }
    if (client !== navidromeClient) return reply.code(409).send(connectionChanged)
    return {
      songCount: songs.length,
      artistCount: artists.size,
      albumCount: albums.size,
      playlists: playlists.map((p: any) => ({
        id: String(p.id ?? ''),
        name: p.name ?? '',
        songCount: p.songCount ?? 0,
        public: p.public ?? false,
        owner: p.owner ?? '',
        coverArt: String(p.coverArt ?? '') || null,
      })),
    }
  })

  app.get<{ Querystring: {kind?: string} }>('/api/v1/navidrome/groups', async (req, reply) => {
    const kind = req.query.kind
    if (kind !== 'artist' && kind !== 'album') return reply.code(400).send({error: 'Unknown grouping'})
    const groups = new Map<string, { name: string; count: number; coverArt?: string }>()
    for (const song of library.getSongs()) {
      const name = song[kind]
      if (!name) continue
      const group = groups.get(name) ?? { name, count: 0 }
      group.count++
      group.coverArt ||= song.coverArt
      groups.set(name, group)
    }
    return [...groups.values()].sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
  })
  // 曲库歌曲列表（来自本地缓存，含封面/时长/格式，供"曲库歌曲"页）
  //   分页 + keyword 过滤（title/artist/album 包含，大小写不敏感），避免大库一次性传输+渲染卡顿
  app.get<{ Querystring: { page?: string; pageSize?: string; keyword?: string; album?: string; artist?: string; starred?: string } }>('/api/v1/navidrome/songs', async (req, reply) => {
    const page = Math.max(1, parseInt(req.query.page ?? '1', 10) || 1)
    const pageSize = Math.max(1, Math.min(500, parseInt(req.query.pageSize ?? '18', 10) || 18))
    const kw = (req.query.keyword ?? '').trim().toLowerCase()
    const all = library.getSongs()
    const client = navidromeClient
    const ids = req.query.starred === "1" ? await client.getStarredSongIds() : null
    if (client !== navidromeClient) return reply.code(409).send(connectionChanged)
    const scoped = all.filter(s => (!ids || ids.has(s.id)) && (!req.query.album || req.query.album === s.album) && (!req.query.artist || req.query.artist === s.artist))
    // keyword 过滤
    const filtered = kw
      ? scoped.filter((s) => `${s.title} ${s.artist} ${s.album ?? ''}`.toLowerCase().includes(kw))
      : scoped
    const total = filtered.length
    const totalPages = Math.max(1, Math.ceil(total / pageSize))
    const start = (page - 1) * pageSize
    const songs = filtered.slice(start, start + pageSize)
    return {
      total,
      page,
      pageSize,
      totalPages,
      loading: library.getStatus().loading,
      songs: songs.map((s) => ({
        id: s.id,
        title: s.title,
        artist: s.artist,
        album: s.album,
        coverArt: s.coverArt ?? null,
        duration: s.duration ?? null,
        suffix: s.suffix ?? null,
        playCount: s.playCount ?? null,
        created: s.created ?? null,
      })),
    }
  })

  // Normal information and playback lyrics must not resolve a MusicHub filesystem path.
  app.get<{ Params: { id: string } }>('/api/v1/navidrome/songs/:id', async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store')
    const { id } = req.params
    if (!validSongId(id)) return reply.code(400).send(invalidSongId)
    const client = navidromeClient
    if (!client.configured) return reply.code(503).send(noNavidrome)
    const song = await client.getSong(id)
    if (client !== navidromeClient) return reply.code(409).send(connectionChanged)
    if (!song) return reply.code(404).send({ error: 'Navidrome 歌曲不存在或获取失败' })
    const { path, ...info } = song
    return { ...info, navidromePath: path && path.length <= 4096 && path.trim() ? path : null }
  })

  app.get<{ Params: { id: string } }>('/api/v1/navidrome/songs/:id/lyrics', async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store')
    const { id } = req.params
    if (!validSongId(id)) return reply.code(400).send(invalidSongId)
    const client = navidromeClient
    if (!client.configured) return reply.code(503).send(noNavidrome)
    const lyrics = await client.getSongLyrics(id, library.peekSong(id))
    if (client !== navidromeClient) return reply.code(409).send(connectionChanged)
    if (!lyrics) return reply.code(502).send({ error: '无法读取 Navidrome 歌词' })
    return lyrics
  })

  // Independent endpoint: preserve the three legacy lists for existing consumers.
  app.get('/api/v1/navidrome/home-shelves', async (_req, reply) => {
    const client = navidromeClient
    const songs = [...library.getSongs()]
    const stars = await client.getStarredSongIds()
    if (client !== navidromeClient) return reply.code(409).send(connectionChanged)
    let seed = Math.floor(Date.now() / 21600000) >>> 0
    for (let i=songs.length-1; i>0; i--) {
      seed = (Math.imul(seed,1664525)+1013904223) >>> 0
      const j = seed % (i+1); [songs[i],songs[j]] = [songs[j]!,songs[i]!]
    }
    const byGenre = (pattern: RegExp) => songs.filter(s => pattern.test(s.genre ?? '')).slice(0,15)
    const cutoff = Date.now() - 30*86400000
    return {
      library: songs.slice(0,15), favorites: songs.filter(s=>stars.has(s.id)).slice(0,15),
      kids: byGenre(/儿歌|儿童歌曲|童谣|children|kids/i), folk: byGenre(/民谣|\bfolk\b/i),
      relaxed: byGenre(/轻音乐|舒缓|放松|easy listening|ambient|relax/i),
      popular: songs.filter(s=>(s.playCount ?? 0)>0).sort((a,b)=>b.playCount!-a.playCount!).slice(0,15),
      rediscover: songs.filter(s=>Date.parse(s.played ?? '')<cutoff).sort((a,b)=>Date.parse(a.played!)-Date.parse(b.played!)).slice(0,15),
    }
  })
  // 首页推荐：3 个榜单各 N 首（默认5），全部从本地曲库排序
  //   new=新歌推荐(created 降序) / taste=偏好推荐(playCount 降序) / longTime=好久没听(playCount>0 升序)
  app.get<{ Querystring: { limit?: string } }>('/api/v1/navidrome/recommendations', async (req) => {
    const limit = Math.max(1, Math.min(20, parseInt(req.query.limit ?? '5', 10) || 5))
    const all = library.getSongs()
    const pick = (arr: typeof all) => arr.slice(0, limit).map((s) => ({
      id: s.id, title: s.title, artist: s.artist, album: s.album,
      coverArt: s.coverArt ?? null, duration: s.duration ?? null, playCount: s.playCount ?? null, created: s.created ?? null,
    }))
    // 新歌推荐：created 降序（无 created 视为最旧）
    const newSongs = [...all].sort((a, b) => (b.created ?? '').localeCompare(a.created ?? ''))
    // 偏好推荐：playCount 降序（听得多=偏好，无 playCount 视为 0）
    const taste = [...all].sort((a, b) => (b.playCount ?? 0) - (a.playCount ?? 0))
    // 好久没听：playCount>0 的里升序（听得少但又听过的），无足够则用 playCount==0 的兜底
    const played = all.filter((s) => (s.playCount ?? 0) > 0).sort((a, b) => (a.playCount ?? 0) - (b.playCount ?? 0))
    const longTime = played.length >= limit ? played : [...played, ...all.filter((s) => !s.playCount)]
    return {
      new: pick(newSongs),
      taste: pick(taste),
      longTime: pick(longTime),
    }
  })

  // 歌单详情（含内含歌曲，供"曲库歌单"页点击进入详情）
  app.get<{ Params: { id: string } }>('/api/v1/navidrome/playlist/:id', async (req, reply) => {
    const client = navidromeClient
    const r = await client.getPlaylist(req.params.id)
    if (client !== navidromeClient) return reply.code(409).send(connectionChanged)
    if (!r?.playlist) return reply.code(404).send({ error: '歌单不存在或获取失败' })
    const pl: any = r.playlist
    const entries = (pl.entry ?? []).map((s: any) => ({
      id: String(s.id ?? ''),
      title: s.title ?? '',
      artist: s.artist ?? '',
      album: s.album ?? '',
      coverArt: String(s.coverArt ?? '') || null,
      duration: typeof s.duration === 'number' ? s.duration : null,
      suffix: typeof s.suffix === 'string' ? s.suffix : null,
      playCount: typeof s.playCount === 'number' ? s.playCount : null,
    }))
    return {
      id: String(pl.id ?? ''),
      name: pl.name ?? '',
      songCount: pl.songCount ?? entries.length,
      public: pl.public ?? false,
      owner: pl.owner ?? '',
      coverArt: String(pl.coverArt ?? '') || null,
      comment: pl.comment ?? '',
      songs: entries,
    }
  })

  // 封面图代理：凭据不暴露给浏览器，前端 <img src="/cover/:id">
  app.get<{ Params: { id: string } }>('/api/v1/navidrome/cover/:id', async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store')
    const client = navidromeClient
    const cover = await client.getCoverArt(req.params.id)
    if (client !== navidromeClient) return reply.code(409).send(connectionChanged)
    if (!cover) return reply.code(404).send({ error: '封面不存在' })
    return reply.header('X-Content-Type-Options', 'nosniff').type(cover.mimeType).send(cover.bytes)
  })

  // 音视频流代理：保留 Range / 206 / 416，支持浏览器拖动播放进度。
  app.get<{ Params: { id: string } }>('/api/v1/navidrome/stream/:id', async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store')
    reply.header('X-Content-Type-Options', 'nosniff')
    const { id } = req.params
    if (!validSongId(id)) return reply.code(400).send(invalidSongId)
    const client = navidromeClient
    if (!client.configured) return reply.code(503).send(noNavidrome)
    // A cold snapshot must not kick off a refresh/metadata prewarm just to play
    // a song. Only Navidrome can supply the suffix when it is not cached.
    const cachedSuffix = library.peekSong(id)?.suffix
    const suffix = cachedSuffix || (await client.getSong(id))?.suffix
    if (client !== navidromeClient) return reply.code(409).send(connectionChanged)
    const raw = videoSuffix.test(suffix?.replace(/^\./, '') || '')
    return proxyMediaStream(req, reply, client.streamUrl(id, raw), suffix, async (input, init) => {
      try {
        const upstream = await fetch(input, { ...init, redirect: 'error' })
        // Subsonic may send API errors with HTTP 200. Never relay these as media.
        const type = upstream.headers.get('content-type')?.split(';', 1)[0] || ''
        if (client === navidromeClient && (!upstream.ok || !/^(?:text\/|.*(?:json|xml)$)/i.test(type))) return upstream
        await upstream.body?.cancel()
      } catch { /* Never expose a credential-bearing upstream URL in errors. */ }
      throw new Error('无法读取 Navidrome 音视频流')
    })
  })

  app.post<{ Querystring: RefreshQuery }>('/api/v1/navidrome/library/refresh', async (req) => {
    const scanFirst = req.query.scan_first === 'true' || req.query.scan_first === '1'
    library.refresh(scanFirst)
    return { status: 'ok', scanning: library.getStatus().loading }
  })

  app.post<{ Body: MatchBody }>('/api/v1/navidrome/match', async (req, reply) => {
    const { keyword, platforms } = req.body ?? {}
    if (!keyword?.trim()) return reply.code(400).send({ error: 'keyword is required' })

    // 确定搜索平台
    let targets: Platform[] = ALL_PLATFORMS
    if (platforms?.length) {
      const parsed = platforms.filter((p): p is Platform => isPlatform(p))
      if (parsed.length) targets = parsed
    }

    const agg = await searchService.searchAggregate(keyword.trim(), 1, targets)
    // 汇总各平台结果为 MatchInput，跨平台去重（按 searchMatchKey）
    const allSongs: MatchInput[] = []
    const seen = new Set<string>()
    const sourceStats: { platform: string; total: number; ok: boolean }[] = []
    for (const r of agg.results) {
      sourceStats.push({ platform: r.platform, total: r.total, ok: r.ok })
      for (const s of r.list) {
        const input = toMatchInput([s], r.platform)[0]!
        const dedupKey = `${input.title}|${input.artist}`.toLowerCase()
        if (seen.has(dedupKey)) continue
        seen.add(dedupKey)
        allSongs.push(input)
      }
    }

    const libIndex = library.getIndex()
    const { matched, unmatched } = matchSongs(allSongs, libIndex)
    return {
      keyword: agg.keyword,
      sourceStats,
      searchTotal: allSongs.length,
      matched,
      matchedCount: matched.length,
      unmatched: unmatched.slice(0, 50),
      unmatchedCount: unmatched.length,
    }
  })

  app.post<{ Body: CreatePlaylistBody }>('/api/v1/navidrome/playlist/create', async (req, reply) => {
    const { name, song_ids, desc } = req.body ?? {}
    if (!name?.trim()) return reply.code(400).send({ error: 'name is required' })
    if (!song_ids?.length) return reply.code(400).send({ error: 'song_ids is required' })
    const playlistId = await navidromeClient.createPlaylist(name.trim(), song_ids, undefined, desc?.trim() || undefined)
    if (!playlistId) return reply.code(500).send({ error: '创建歌单失败' })
    return { success: true, playlistId, playlistName: name, songCount: song_ids.length }
  })

  // 更新歌单元信息：改名(name) + 改描述(desc)，可任意组合
  app.post<{ Body: UpdatePlaylistBody }>('/api/v1/navidrome/playlist/update', async (req, reply) => {
    const { name, desc } = req.body ?? {}
    if (!name?.trim() && desc === undefined) return reply.code(400).send({ error: 'name 或 desc 至少传一个' })
    // playlistId 从 query 取（与 create 区分，update 需指定目标歌单）
    const id = (req.query as { id?: string }).id
    if (!id) return reply.code(400).send({ error: 'id is required' })
    const ok = await navidromeClient.updatePlaylist(id, { name: name?.trim() || undefined, comment: desc })
    if (!ok) return reply.code(500).send({ error: '更新歌单失败' })
    return { success: true }
  })

  // 从歌单移除单曲（按歌曲在歌单中的索引）
  app.post<{ Params: { id: string }; Body: RemoveSongBody }>('/api/v1/navidrome/playlist/:id/remove', async (req, reply) => {
    const { id } = req.params
    const { song_id } = req.body ?? {}
    if (!song_id) return reply.code(400).send({ error: 'song_id is required' })
    // 取歌单详情定位歌曲索引
    const r = await navidromeClient.getPlaylist(id)
    const entries = r?.playlist?.entry ?? []
    const index = entries.findIndex((s: any) => String(s.id) === song_id)
    if (index < 0) return reply.code(404).send({ error: '歌曲不在歌单中' })
    const ok = await navidromeClient.removePlaylistSong(id, index)
    if (!ok) return reply.code(500).send({ error: '移出失败' })
    return { success: true, removedIndex: index }
  })

  // 删除歌单
  app.delete<{ Params: { id: string } }>('/api/v1/navidrome/playlist/:id', async (req, reply) => {
    const ok = await navidromeClient.deletePlaylist(req.params.id)
    if (!ok) return reply.code(500).send({ error: '删除歌单失败' })
    return { success: true }
  })

  // 已收藏歌曲 id 列表（供曲库歌曲页批量比对收藏状态）
  app.get('/api/v1/navidrome/starred', async (_req, reply) => {
    const client = navidromeClient
    const ids = await client.getStarredSongIds()
    if (client !== navidromeClient) return reply.code(409).send(connectionChanged)
    return { ids: Array.from(ids) }
  })

  // 收藏歌曲
  app.post<{ Params: { id: string } }>('/api/v1/navidrome/star/:id', async (req, reply) => {
    const ok = await navidromeClient.starSong(req.params.id)
    if (!ok) return reply.code(500).send({ error: '收藏失败' })
    return { success: true }
  })

  // 取消收藏歌曲
  app.post<{ Params: { id: string } }>('/api/v1/navidrome/unstar/:id', async (req, reply) => {
    const ok = await navidromeClient.unstarSong(req.params.id)
    if (!ok) return reply.code(500).send({ error: '取消收藏失败' })
    return { success: true }
  })

  // 按歌曲列表逐首匹配（保留 index 对应前端表格行，不去重）。供搜索结果/歌单详情打"已在曲库"标记。
  app.post<{ Body: { songs?: MatchInput[] } }>('/api/v1/navidrome/match/songs', async (req, reply) => {
    const { songs } = req.body ?? {}
    if (!Array.isArray(songs) || !songs.length) return reply.code(400).send({ error: 'songs (non-empty) required' })
    const libIndex = library.getIndex()
    const results = songs.map((s, index) => {
      const { matched, isFuzzy } = matchOne(s, libIndex)
      return matched
        ? { index, matched: true, libId: matched.id, libTitle: matched.title, libArtist: matched.artist, album: matched.album, isFuzzy }
        : { index, matched: false }
    })
    return { results, librarySize: library.getStatus().size }
  })
}
