import assert from 'node:assert/strict'
import { test } from 'node:test'
import Fastify from 'fastify'
import sharp from 'sharp'
import { createSession, destroySession, SESSION_COOKIE } from '../src/core/auth/index.js'
import { config } from '../src/core/config.js'
import { registerAuthGuard } from '../src/routes/auth.js'
import type { MusicInfo } from '../src/core/adapters/common.js'
import kg from '../src/core/adapters/kg/musicSearch.js'
import tx from '../src/core/adapters/tx/musicSearch.js'
import wy from '../src/core/adapters/wy/musicSearch.js'
import { getMgLyric } from '../src/core/adapters/mg/lyric.js'
import { createTrackCandidateLookup, type CandidateDependencies } from '../src/core/search/candidates.js'
import type { AggregatePlatformResult } from '../src/core/search/index.js'
import { searchRoutes } from '../src/routes/search.js'
import { parseTxGenre } from '../src/core/adapters/tx/genre.js'

const SEARCH_URL = '/api/v1/search/candidates'
const LYRICS_URL = `${SEARCH_URL}/lyrics`
const MG_URL = 'https://d.musicapp.migu.cn/data/oss/lyrics/example.lrc'
const song = (source: string, songmid: MusicInfo['songmid'], fields: Partial<MusicInfo> = {}): MusicInfo => ({
  source, songmid, name: 'Fixture song', singer: 'Fixture artist', albumName: 'Fixture album', types: [], _types: {}, ...fields,
})
const platform = (platform: AggregatePlatformResult['platform'], list: MusicInfo[]): AggregatePlatformResult => ({ platform, ok: true, total: list.length, list })

async function setup(t: { after: (fn: () => Promise<void>) => unknown }, results: AggregatePlatformResult[], overrides: Partial<CandidateDependencies> = {}) {
  const app = Fastify()
  t.after(() => app.close())
  await app.register(searchRoutes, { candidates: {
    search: async (keyword, page) => ({ keyword, page, results }),
    lyric: async () => { assert.fail('Unselected candidate triggered an upstream lyric call') },
    ...overrides,
  } })
  const search = (query = 'keyword=Fixture') => app.inject({ url: `${SEARCH_URL}?${query}` })
  const post = (payload: Record<string, unknown> | unknown[]) => app.inject({ method: 'POST', url: LYRICS_URL, payload })
  return { search, post }
}

test('candidate search issues only a receipt; explicit selection looks up that exact song once', async t => {
  const calls: unknown[][] = []
  const { search, post } = await setup(t, [
    platform('wy', [song('wy', 123, { name: 'First' }), song('wy', 124, { date: '2024-02-29', name: 'Second' })]),
    platform('mg', [song('mg', 'a124', { lrcUrl: MG_URL, copyrightId: 'internal' })]),
  ], { lyric: async (...args) => { calls.push(args); return { lyric: '[00:01.000]Only the chosen song', tlyric: 'not returned' } } })
  const response = await search()
  assert.equal(response.statusCode, 200)
  assert.equal(response.headers['cache-control'], 'no-store')
  assert.deepEqual(calls, [])
  const { results } = response.json()
  const [first, second] = results[0].list
  assert.notEqual(first.candidateId, second.candidateId)
  assert.equal(Object.hasOwn(first, 'date'), false)
  assert.equal(Object.hasOwn(first, 'genre'), false)
  assert.equal(second.date, '2024-02-29')
  assert.equal(Object.hasOwn(second, 'songmid'), false)
  assert.equal(Object.hasOwn(results[1].list[0], 'lrcUrl'), false)
  assert.equal(Object.hasOwn(results[1].list[0], 'copyrightId'), false)
  const [one, two] = await Promise.all([post({ candidateId: second.candidateId }), post({ candidateId: second.candidateId })])
  assert.equal(one.statusCode, 200)
  assert.equal(two.statusCode, 200)
  assert.deepEqual([one.json().lyrics, two.json().lyrics].filter(Boolean), ['[00:01.000]Only the chosen song'])
  assert.deepEqual(calls, [['wy', { source: 'wy', songmid: '124', name: '', singer: '', types: [], _types: {} }, { candidateOnly: true }]])
})

test('candidates return only nonempty writable provider tags and preserve explicit compilation false/zero', async t => {
  const supplied = {
    albumArtist: ' Various Artists ', genre: ' 中文摇滚 ', tags: '通勤必听;流行', composer: 'Composer', comment: 'Provider note',
    isrc: 'USAAA2400001', lyricist: 'Lyricist', language: '普通话', copyright: '© Fixture', publisher: 'Label',
    bpm: '120', trackTotal: 12, discTotal: '02', compilation: false,
    lyrics: 'Inline lyrics should not leak', songmid: 'internal', duration: 12, _types: { secret: 'private' },
  }
  const invalid = {
    albumArtist: null, genre: '47', composer: ' ', comment: 'bad\u0000text', lyricist: 'x'.repeat(2049), language: 7,
    isrc: ['USAAA2400001'], publisher: {}, trackTotal: 0, discTotal: 10000, bpm: 100.5, compilation: 'maybe',
  } as unknown as MusicInfo['tags']
  const { search } = await setup(t, [platform('wy', [
    song('wy', 1, { tags: supplied, date: '2024-02-29', trackNumber: '07', discNumber: '2' }),
    song('wy', 2, { name: '', singer: ' ', albumName: undefined, tags: invalid, date: '2023-02-29', trackNumber: '0', discNumber: '10000' }),
    song('wy', 3, { tags: { compilation: 0 } }),
    song('wy', 4, { tags: { compilation: true } }),
  ]), { platform: 'mg', ok: false, total: 0, list: [], error: 'upstream secret/internal request details' }])

  const { results } = (await search()).json()
  const [all, rejected, zero, one] = results[0].list
  assert.deepEqual(all.tags, {
    title: 'Fixture song', artist: 'Fixture artist', album: 'Fixture album', albumArtist: 'Various Artists',
    genre: '中文摇滚', tags: '通勤必听;流行', date: '2024-02-29', trackNumber: 7, discNumber: 2,
    composer: 'Composer', comment: 'Provider note', isrc: 'USAAA2400001', lyricist: 'Lyricist', language: '普通话',
    copyright: '© Fixture', publisher: 'Label', bpm: 120, trackTotal: 12, discTotal: 2, compilation: 0,
  })
  assert.deepEqual([all.date, all.trackNumber, all.discNumber], ['2024-02-29', '7', '2'])
  assert.deepEqual(rejected.tags, {})
  assert.equal(Object.hasOwn(rejected, 'date'), false)
  assert.equal(Object.hasOwn(rejected, 'trackNumber'), false)
  assert.equal(Object.hasOwn(rejected, 'discNumber'), false)
  assert.deepEqual(zero.tags, { title: 'Fixture song', artist: 'Fixture artist', album: 'Fixture album', compilation: 0 })
  assert.equal(one.tags.compilation, 1)
  assert.deepEqual(results[1], { platform: 'mg', ok: false, total: 0, list: [], error: 'search failed' })
})

test('APPKEY exchanges only an exact, fresh image receipt for the chosen provider JPEG', async t => {
  const app = Fastify()
  const savedAuth = { ...config.auth }
  const headers = { 'x-api-key': 'candidate-fixture-key' }
  Object.assign(config.auth, { enabled: true, apiKey: headers['x-api-key'] })
  const session = createSession()
  t.after(async () => { await app.close(); destroySession(session); Object.assign(config.auth, savedAuth) })
  registerAuthGuard(app)
  const png = await sharp({ create: { width: 1600, height: 800, channels: 3, background: '#657766' } }).png().toBuffer()
  const calls: unknown[] = []
  let now = 1_000
  await app.register(searchRoutes, {
    candidates: {
      search: async (keyword, page) => ({ keyword, page, results: [
        platform('wy', [song('wy', '123', { img: 'https://p2.music.126.net/first.png' }), song('wy', '124', { img: 'https://unsupported.example/ignored.png' })]),
        platform('mg', [song('mg', 'a1', { img: 'http://d.musicapp.migu.cn/selected.png' })]),
      ] }),
      now: () => now,
      lyric: async () => ({ lyric: 'First lyrics' }),
    },
    fetchImage: async (url, init) => {
      calls.push(url)
      assert.equal(init?.redirect, 'error')
      assert.ok(init?.signal instanceof AbortSignal)
      assert.deepEqual(init?.headers, { accept: 'image/*' })
      return new Response(new Uint8Array(png))
    },
  })
  const search = () => app.inject({ url: `${SEARCH_URL}?keyword=Fixture`, headers })
  const cover = (payload: Record<string, unknown> | unknown[], requestHeaders: Record<string, string> = headers) =>
    app.inject({ method: 'POST', url: `${SEARCH_URL}/cover`, payload, headers: requestHeaders })
  const { results } = (await search()).json()
  const [withLyrics, unsupported] = results[0].list
  const [selected] = results[1].list
  assert.ok(withLyrics.coverCandidateId && withLyrics.candidateId)
  assert.notEqual(withLyrics.coverCandidateId, withLyrics.candidateId)
  assert.equal(Object.hasOwn(unsupported, 'coverCandidateId'), false)
  assert.equal(Object.hasOwn(selected, 'candidateId'), false)
  assert.equal(selected.img, 'http://d.musicapp.migu.cn/selected.png')
  assert.equal((await cover({ candidateId: selected.coverCandidateId }, {})).statusCode, 401)
  assert.equal((await cover({ candidateId: selected.coverCandidateId }, { cookie: `${SESSION_COOKIE}=${session}` })).statusCode, 401)
  for (const body of [{ url: selected.img }, { candidateId: selected.coverCandidateId, url: selected.img }, { candidateId: selected.img }, [selected.coverCandidateId]]) {
    assert.equal((await cover(body)).statusCode, 400)
  }
  const withUrlQuery = await app.inject({
    method: 'POST', url: `${SEARCH_URL}/cover?url=${encodeURIComponent(selected.img)}`,
    payload: { candidateId: selected.coverCandidateId }, headers,
  })
  assert.equal(withUrlQuery.statusCode, 400)
  assert.equal((await cover({ candidateId: withLyrics.candidateId })).statusCode, 204)
  assert.deepEqual((await app.inject({ method: 'POST', url: LYRICS_URL, payload: { candidateId: withLyrics.candidateId }, headers })).json(), { lyrics: 'First lyrics' })
  assert.deepEqual(calls, [])
  const [one, two] = await Promise.all([cover({ candidateId: selected.coverCandidateId }), cover({ candidateId: selected.coverCandidateId })])
  assert.deepEqual([one.statusCode, two.statusCode].sort(), [200, 204])
  const ready = one.statusCode === 200 ? one : two
  assert.equal(ready.headers['cache-control'], 'no-store')
  assert.equal(ready.headers['content-type'], 'image/jpeg')
  assert.equal(ready.headers['x-content-type-options'], 'nosniff')
  const metadata = await sharp(ready.rawPayload).metadata()
  assert.deepEqual([metadata.format, metadata.width, metadata.height], ['jpeg', 1200, 600])
  assert.deepEqual(calls, ['https://d.musicapp.migu.cn/selected.png'])
  now += 5 * 60_000
  assert.equal((await cover({ candidateId: withLyrics.coverCandidateId })).statusCode, 204)
  assert.equal(calls.length, 1)
})

test('malformed candidate selectors are rejected and unknown/expired receipts never call lyrics', async t => {
  let now = 1_000
  let calls = 0
  const { search, post } = await setup(t, [platform('kw', [song('kw', '123')])], {
    now: () => now,
    lyric: async () => { calls++; return null },
  })
  const { candidateId } = (await search()).json().results[0].list[0]
  for (const body of [
    {}, { candidateId: '123' }, { candidateId: 123 }, [candidateId], { candidateId: ` ${candidateId}` },
    { candidateId, songmid: '123' }, { candidateId, lrcUrl: MG_URL }, { candidateId, platform: 'mg' },
  ]) assert.equal((await post(body)).statusCode, 400)
  for (const query of ['keyword=x&keyword=y', 'keyword=%00', 'keyword=x&limit=10', 'keyword=%20']) {
    assert.equal((await search(query)).statusCode, 400)
  }
  const unknown = await post({ candidateId: 'x'.repeat(32) })
  assert.equal(unknown.statusCode, 200)
  assert.deepEqual(unknown.json(), {})
  now += 5 * 60_000
  assert.deepEqual((await post({ candidateId })).json(), {})
  assert.equal(calls, 0)
})

test('unsupported provider IDs and Migu non-allowlisted URLs do not receive lyric receipts', async t => {
  const { search } = await setup(t, [
    platform('kw', [song('kw', '123\n'), song('kw', '0'), song('kg', '123')]),
    platform('tx', [song('tx', 'not a song ID'), song('tx', '123')]),
    platform('kg', [song('kg', 123, { hash: 'not-a-hash' })]),
    platform('mg', [song('mg', 'a1', { lrcUrl: 'http://d.musicapp.migu.cn/data/oss/a.lrc' }), song('mg', 'a2', { lrcUrl: 'https://other.example/data/oss/a.lrc' }), song('mg', 'a3', { lrcUrl: MG_URL })]),
  ])
  const entries = (await search()).json().results.flatMap((result: { list: Record<string, unknown>[] }) => result.list)
  assert.deepEqual(entries.map((entry: Record<string, unknown>) => Object.hasOwn(entry, 'candidateId')), [false, false, false, false, false, false, false, false, true])
})

test('provider misses, failures and unwriteable or placeholder lyrics omit the field', async t => {
  const outcomes = [null, new Error('provider secret'), { lyric: '  ' }, { lyric: '[ar:Fixture]\n[00:00.00]纯音乐，请欣赏。' }, { lyric: '<!DOCTYPE html><html>' }, { lyric: 'x\u0000y' }, { lyric: 'x'.repeat(32_769) }]
  const { search, post } = await setup(t, [platform('kw', [song('kw', '1')])], {
    lyric: async () => {
      const next = outcomes.shift()!
      if (next instanceof Error) throw next
      return next
    },
  })
  while (outcomes.length) {
    const [entry] = (await search()).json().results[0].list
    const response = await post({ candidateId: entry.candidateId })
    assert.equal(response.statusCode, 200)
    assert.deepEqual(response.json(), {})
  }
})

test('known search provider publication fields are normalized; missing or invalid dates and genre codes stay absent', () => {
  const kugou = { Audioid: 123, FileHash: 'a'.repeat(32), SongName: 'Fixture', AlbumName: 'Album', AlbumID: 2, Duration: 200,
    FileSize: 0, HQFileSize: 0, HQFileHash: '', SQFileSize: 0, SQFileHash: '', ResFileSize: 0, ResFileHash: '' }
  const qq = { id: 12, mid: '00123456789012', title: 'Fixture', interval: 200, file: { media_mid: '011', size_128mp3: 0, size_320mp3: 0, size_flac: 0, size_hires: 0 }, genre: 1 }
  const netease = { id: 124, name: 'Fixture', dt: 1000, ar: [{ name: 'Fixture' }], al: { id: 12, name: 'Album', picUrl: '' }, privilege: { maxBrLevel: 'standard', maxbr: 128000 } }
  const mapWy = (publishTime?: number) => wy.handleResult([{ baseInfo: { simpleSongData: { ...netease, publishTime } } }])[0]
  assert.equal(kg.filterData({ ...kugou, PublishDate: '2003-07-31' }).date, '2003-07-31')
  assert.equal(tx.handleResult([{ ...qq, time_public: '2024-02-29' }])[0].date, '2024-02-29')
  assert.equal(mapWy(Date.UTC(2024, 11, 31, 23, 55)).date, '2024-12-31')
  const withPosition = (no: number, cd: string) => wy.handleResult([{ baseInfo: { simpleSongData: { ...netease, no, cd } } }])[0]
  assert.equal(withPosition(7, '01').trackNumber, '7')
  assert.equal(withPosition(7, '01').discNumber, '1')
  assert.equal(withPosition(0, 'CD 1').trackNumber, undefined)
  assert.equal(withPosition(0, 'CD 1').discNumber, undefined)
  for (const entry of [kg.filterData(kugou), kg.filterData({ ...kugou, PublishDate: '0000-00-00' }),
    tx.handleResult([{ ...qq, time_public: '2023-02-29' }])[0], tx.handleResult([{ ...qq, time_public: '' }])[0], mapWy(0), mapWy(NaN)]) {
    assert.equal(Object.hasOwn(entry, 'date'), false)
    assert.equal(entry.tags?.genre, undefined)
  }
  assert.equal(tx.handleResult([{ ...qq, time_public: '2024-02-29' }])[0].tags?.genre, undefined)
})

test('QQ candidate mapping carries explicit genre display text and typed release fields, not category codes', async t => {
  const qq = {
    id: 12, mid: '00123456789012', title: 'Provider title', interval: 200, time_public: '2024-02-29',
    singer: [{ name: 'Provider singer', mid: 'provider-singer-id' }], album: { name: 'Provider album', mid: 'provider-album-id' },
    index_album: 3, index_cd: 2, bpm: 128, language: 1,
    file: { media_mid: 'private-media-id', size_128mp3: 0, size_320mp3: 0, size_flac: 0, size_hires: 0 },
  }
  const display = tx.handleResult([{ ...qq, genre: '  Indie Pop  ' }])
  const rejected = tx.handleResult([
    { ...qq, genre: 2, bpm: 0, index_album: 0, index_cd: 0 },
    { ...qq, genre: '2' },
    { ...qq, genre: 'genre_12' },
  ])
  const { search } = await setup(t, [platform('tx', [...display, ...rejected])])
  const [candidate, zero, ...codes] = (await search()).json().results[0].list
  assert.deepEqual(candidate.tags, {
    title: 'Provider title', artist: 'Provider singer', album: 'Provider album', genre: 'Indie Pop', date: '2024-02-29',
    trackNumber: 3, discNumber: 2, bpm: 128,
  })
  assert.deepEqual([candidate.name, candidate.singer, candidate.albumName, candidate.date, candidate.trackNumber, candidate.discNumber],
    ['Provider title', 'Provider singer', 'Provider album', '2024-02-29', '3', '2'])
  assert.equal(Object.hasOwn(candidate, 'strMediaMid'), false)
  assert.equal(Object.hasOwn(candidate, 'albumMid'), false)
  assert.deepEqual(zero.tags, { title: 'Provider title', artist: 'Provider singer', album: 'Provider album', date: '2024-02-29' })
  for (const code of codes) assert.equal(Object.hasOwn(code.tags, 'genre'), false)
})

test('QQ detail genre parser keeps display labels and rejects codes', () => {
  const body = (values: unknown[]) => ({
    songinfo: { data: { info: { genre: { content: values.map(value => ({ value })) } } } },
  })
  assert.equal(parseTxGenre(body(['Pop'])), 'Pop')
  assert.equal(parseTxGenre(body([' Pop ', 'Rock', 'Pop'])), 'Pop、Rock')
  assert.equal(parseTxGenre(body([34, '34', 'genre_12', null])), null)
  assert.equal(parseTxGenre({}), null)
})

test('candidate lookup keeps the provider receipt for non-destructive genre enrichment', async () => {
  const genreCalls: unknown[][] = []
  let now = 1_000
  const lookup = createTrackCandidateLookup({
    search: async keyword => ({
      keyword,
      page: 1,
      results: [platform('tx', [song('tx', '0039MnYb0qxYhV', { name: '晴天', singer: '周杰伦', albumName: '叶惠美' })])],
    }),
    lyric: async () => ({ lyric: '[00:01.00]故事的小黄花' }),
    genre: async (platformName, track) => {
      genreCalls.push([platformName, track.songmid])
      return 'Pop'
    },
    now: () => now,
  })
  const { candidateId } = (await lookup.search('晴天', 1)).results[0]!.list[0]!
  assert.ok(candidateId)
  assert.deepEqual(await lookup.genre(candidateId), { genre: 'Pop' })
  assert.deepEqual(genreCalls, [['tx', '0039MnYb0qxYhV']])
  assert.deepEqual(await lookup.lyrics(candidateId), { lyrics: '[00:01.00]故事的小黄花' })
  now += 5 * 60_000
  assert.deepEqual(await lookup.genre(candidateId), {})
})

test('candidate Migu lyrics use only the verified CDN without following redirects or fetching translation', async t => {
  const request = t.mock.method(globalThis, 'fetch', async () => new Response('[00:01.0]Fixture lyrics'))
  for (const lrcUrl of ['https://d.musicapp.migu.cn.other.example/data/oss/a.lrc', 'https://user@d.musicapp.migu.cn/data/oss/a.lrc', 'https://d.musicapp.migu.cn:444/data/oss/a.lrc', 'https://d.musicapp.migu.cn/anything']) {
    await assert.rejects(getMgLyric(song('mg', '1', { lrcUrl }), { candidateOnly: true }), /unavailable/)
  }
  assert.equal(request.mock.callCount(), 0)
  const lyrics = await getMgLyric(song('mg', '1', { lrcUrl: MG_URL, mrcUrl: 'https://other.example/lyric', trcUrl: MG_URL }), { candidateOnly: true })
  assert.equal(lyrics.lyric, '[00:01.0]Fixture lyrics')
  assert.equal(request.mock.callCount(), 1)
  const [url, options] = request.mock.calls[0].arguments
  assert.equal(url, MG_URL)
  assert.equal(options.redirect, 'error')
  assert.ok(options.signal instanceof AbortSignal)
})
