import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import Fastify from 'fastify'

const api = '/api/v1/navidrome'
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+hstsAAAAASUVORK5CYII=', 'base64')
const password = 'test only & unlogged'
const name = 'Navidrome Test Account'
const songId = 'song/空格 & q'
const song = { id: songId, title: '双语 🎵', artist: 'A & B', album: 'Original', path: '/remote/not-mounted/Track.flac', year: 2026, size: 12000000, bitRate: 746, suffix: 'flac', genre: 'Folk', channels: 2, duration: 137, coverArt: 'cover' }
const jsonResponse = (value: object) => JSON.stringify({ 'subsonic-response': { status: 'ok', ...value } })

// A private, ephemeral fake Navidrome exercises the real HTTP/auth transport and
// the registered MusicHub routes. No local music or real Navidrome is required.
test('personal library media is fetched through guarded, Navidrome-only routes', async t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'musichub-navidrome-playback-'))
  const app = Fastify()
  const calls: { endpoint: string; params: URLSearchParams; range?: string; ifRange?: string }[] = []
  const upstream = createServer((req, res) => {
    const url = new URL(req.url!, 'http://localhost')
    const endpoint = url.pathname.replace(/^\/library\/rest\//, '')
    const params = url.searchParams
    calls.push({ endpoint, params, range: req.headers.range, ifRange: req.headers['if-range'] as string | undefined })
    const id = params.get('id')
    const json = (data: object) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(jsonResponse(data))
    switch (endpoint) {
      case 'getLyricsBySongId':
        if (id === songId) {
          json({ lyricsList: { structuredLyrics: [null, { synced: true, line: [{ start: '1505', value: 'second' }, { start: -1, value: 'first' }, { start: 1505, value: 'same timestamp' }, { start: 1, value: ' ' }] }] } })
        } else if (id === 'plain') {
          json({ lyricsList: { structuredLyrics: [{ synced: false, line: [{ start: 2000, value: 'A' }, { start: 0, value: 'B' }] }] } })
        } else if (id === 'legacy') {
          json({ status: 'failed', error: { code: 70, message: req.url } })
        } else {
          json({ lyricsList: { structuredLyrics: [{ line: [{ value: '' }] }] } })
        }
        return
      case 'getLyrics':
        json({ lyrics: { value: params.get('title') === song.title ? '[00:01.23]旧服务歌词' : '' } })
        return
      case 'getSong':
        json({ song: { ...song, id: id === 'mismatch' ? songId : id, title: id === 'empty' ? 'No lyrics' : song.title, suffix: id === 'video' ? 'mp4' : song.suffix, password, ignoredObject: { path: root } } })
        return
      case 'getArtists':
        json({ artists: { index: [{ artist: [{ id: 'artist-id' }] }] } })
        return
      case 'getArtist':
        json({ artist: { album: [{ id: 'album-id' }] } })
        return
      case 'getAlbum':
        json({ album: { song: [song, { ...song, id: 'legacy' }] } })
        return
      case 'getCoverArt':
        if (id === 'bad-art') { res.writeHead(200, { 'Content-Type': 'application/octet-stream' }).end(Buffer.alloc(200)); return }
        res.writeHead(200, { 'Content-Type': 'image/png' }).end(png)
        return
      case 'stream':
        if (id === 'redirect') { res.writeHead(302, { Location: `/redirection-target?${params}` }).end(); return }
        if (id === 'upstream-error') { json({ status: 'failed', error: { code: 40, message: req.url } }); return }
        if (req.headers.range === 'bytes=100-') { res.writeHead(416, { 'Content-Range': 'bytes */10', 'Content-Type': 'text/plain' }).end('out of range'); return }
        res.writeHead(206, { 'Content-Range': 'bytes 2-4/10', 'Accept-Ranges': 'bytes', 'Content-Type': id === 'video' ? 'video/mp4' : 'audio/mpeg' }).end('abc')
        return
      default:
        json({ status: 'failed' })
    }
  })
  const previous = { ...process.env }
  t.after(async () => {
    await app.close()
    await new Promise<void>((resolve, reject) => upstream.close(error => error ? reject(error) : resolve()))
    for (const key of ['CONFIG_PATH', 'DATA_DIR', 'RO_MUSIC_DIR', 'RO_AUTH_APIKEY', 'LOGIN_PASSWORD', 'RO_LOG_LEVEL']) {
      if (previous[key] === undefined) delete process.env[key]
      else process.env[key] = previous[key]
    }
    rmSync(root, { recursive: true, force: true })
  })
  await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve))
  const addr = upstream.address() as { port: number }
  process.env.CONFIG_PATH = path.join(root, 'config.yaml')
  process.env.DATA_DIR = path.join(root, 'data')
  process.env.RO_MUSIC_DIR = path.join(root, 'not-mounted')
  process.env.RO_AUTH_APIKEY = 'test-app-key'
  process.env.LOGIN_PASSWORD = 'test-browser-password'
  process.env.RO_LOG_LEVEL = 'silent'
  writeFileSync(process.env.CONFIG_PATH, JSON.stringify({
    server: {}, auth: { enabled: true, webLogin: { username: 'browser' } },
    download: { dir: '' }, sources: { dir: '' }, log: {},
    scrape: { targetDir: '', libraryLocalDir: '' },
    navidrome: { url: `http://127.0.0.1:${addr.port}/library`, user: name, password },
  }))
  const { authRoutes, registerAuthGuard } = await import('../src/routes/auth.js')
  const { navidromeRoutes } = await import('../src/routes/navidrome.js')
  registerAuthGuard(app)
  await app.register(authRoutes)
  await app.register(navidromeRoutes)

  const lyricUrl = (id: string) => `${api}/songs/${encodeURIComponent(id)}/lyrics`
  for (const url of [lyricUrl(songId), `${api}/songs/${encodeURIComponent(songId)}`, `${api}/stream/video`, `${api}/cover/cover`]) {
    assert.equal((await app.inject({ url })).statusCode, 401)
  }
  assert.equal(calls.length, 0)
  const login = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { username: 'browser', password: process.env.LOGIN_PASSWORD } })
  assert.equal(login.statusCode, 200)
  const headers = { cookie: String(login.headers['set-cookie']).split(';')[0] }
  const get = (url: string, extra = {}) => app.inject({ url, headers: { ...headers, ...extra } })

  const structured = await get(lyricUrl(songId))
  assert.equal(structured.statusCode, 200)
  assert.equal(structured.headers['cache-control'], 'private, no-store')
  assert.deepEqual(structured.json(), { synced: true, lines: [{ start: 0, value: 'first' }, { start: 1505, value: 'second' }, { start: 1505, value: 'same timestamp' }] })
  assert.deepEqual(calls.map(q => q.endpoint), ['getLyricsBySongId'])
  assert.equal(calls.at(-1)?.params.get('id'), songId)

  const plain = await get(lyricUrl('plain'))
  assert.deepEqual(plain.json(), { synced: false, lines: [{ start: 2000, value: 'A' }, { start: 0, value: 'B' }] })

  const legacy = await get(`${lyricUrl('legacy')}?artist=guess&title=Untrusted`)
  assert.deepEqual(legacy.json(), { lrc: '[00:01.23]旧服务歌词' })
  assert.deepEqual(calls.slice(-3).map(q => q.endpoint), ['getLyricsBySongId', 'getSong', 'getLyrics'])
  assert.equal(calls.at(-1)?.params.get('artist'), song.artist)
  assert.equal(calls.at(-1)?.params.get('title'), song.title)
  assert.deepEqual((await get(lyricUrl('empty'))).json(), { lrc: '' })
  assert.deepEqual(calls.slice(-3).map(q => q.endpoint), ['getLyricsBySongId', 'getSong', 'getLyrics'])
  assert.deepEqual((await get(lyricUrl('mismatch'))).json(), { lrc: '' })
  assert.deepEqual(calls.slice(-2).map(q => q.endpoint), ['getLyricsBySongId', 'getSong'])
  assert.equal((await get(`${api}/songs/mismatch`)).statusCode, 404)
  assert.equal((await get(lyricUrl('\0'))).statusCode, 400)

  const detail = await get(`${api}/songs/${encodeURIComponent(songId)}`)
  const { path: navidromePath, ...fields } = song
  assert.deepEqual(detail.json(), { ...fields, navidromePath })
  assert.equal(detail.headers['cache-control'], 'private, no-store')
  const cover = await get(`${api}/cover/cover`)
  assert.equal(cover.headers['content-type'], 'image/png')
  assert.deepEqual(cover.rawPayload, png)
  assert.equal((await get(`${api}/cover/bad-art`)).statusCode, 404)

  const audio = await get(`${api}/stream/${encodeURIComponent(songId)}`, { range: 'bytes=2-4', 'if-range': 'fixture' })
  assert.equal(audio.statusCode, 206)
  assert.equal(audio.headers['content-type'], 'audio/mpeg') // Navidrome chose the encoding.
  assert.equal(audio.headers['content-range'], 'bytes 2-4/10')
  assert.equal(audio.body, 'abc')
  assert.equal(calls.at(-1)?.params.has('format'), false)
  assert.equal(calls.at(-1)?.params.has('maxBitRate'), false)
  assert.equal(calls.at(-1)?.range, 'bytes=2-4')
  assert.equal(calls.at(-1)?.ifRange, 'fixture')
  const video = await get(`${api}/stream/video`, { range: 'bytes=2-4' })
  assert.equal(video.statusCode, 206)
  assert.equal(video.headers['content-type'], 'video/mp4')
  assert.equal(calls.at(-1)?.params.get('format'), 'raw')
  const rangeError = await get(`${api}/stream/video`, { range: 'bytes=100-' })
  assert.equal(rangeError.statusCode, 416)
  assert.equal(rangeError.headers['content-range'], 'bytes */10')
  for (const id of ['redirect', 'upstream-error']) {
    const error = await get(`${api}/stream/${id}`)
    assert.equal(error.statusCode, 502)
    assert.deepEqual(error.json(), { error: '无法读取 Navidrome 音视频流' })
    assert.equal(error.headers.location, undefined)
  }
  assert.equal(calls.some(q => !['getLyricsBySongId', 'getSong', 'getLyrics', 'getCoverArt', 'stream'].includes(q.endpoint)), false,
    'playback, lyrics and info must not refresh the library (or prewarm mapped media) or follow redirects')
  // Normal browsing still refreshes from Navidrome, without serializing its paths.
  const { library } = await import('../src/core/library/cache.js')
  const loaded = new Promise<void>(resolve => {
    const unsubscribe = library.onSnapshot(() => { unsubscribe(); resolve() })
  })
  const refresh = await app.inject({ method: 'POST', url: `${api}/library/refresh`, headers })
  assert.equal(refresh.statusCode, 200)
  await loaded
  assert.deepEqual(calls.slice(-3).map(q => q.endpoint), ['getArtists', 'getArtist', 'getAlbum'])
  const browse = await get(`${api}/songs`)
  assert.deepEqual(browse.json().songs.map((row: { id: string }) => row.id), [songId, 'legacy'])
  assert.doesNotMatch(browse.body, /not-mounted/)
  assert.deepEqual((await get(lyricUrl('legacy'))).json(), { lrc: '[00:01.23]旧服务歌词' })
  assert.deepEqual(calls.slice(-2).map(q => q.endpoint), ['getLyricsBySongId', 'getLyrics'])

  for (const call of calls) {
    assert.equal(call.params.get('u'), name)
    assert.equal(call.params.has('p'), false)
    assert.equal(call.params.get('t'), createHash('md5').update(password + call.params.get('s')).digest('hex'))
  }
})
