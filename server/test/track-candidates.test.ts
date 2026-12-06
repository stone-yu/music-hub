import assert from 'node:assert/strict'
import { test } from 'node:test'
import Fastify from 'fastify'
import type { MusicInfo } from '../src/core/adapters/common.js'
import kg from '../src/core/adapters/kg/musicSearch.js'
import tx from '../src/core/adapters/tx/musicSearch.js'
import wy from '../src/core/adapters/wy/musicSearch.js'
import { getMgLyric } from '../src/core/adapters/mg/lyric.js'
import type { CandidateDependencies } from '../src/core/search/candidates.js'
import type { AggregatePlatformResult } from '../src/core/search/index.js'
import { searchRoutes } from '../src/routes/search.js'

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
    assert.equal(Object.hasOwn(entry, 'genre'), false)
  }
  assert.equal(Object.hasOwn(tx.handleResult([{ ...qq, time_public: '2024-02-29' }])[0], 'genre'), false)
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
