import test from 'node:test'
import assert from 'node:assert/strict'
import { Mina, playCommand } from '../src/core/xiaoai/mina.js'
import Fastify from 'fastify'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'

const dir = mkdtempSync(join(tmpdir(), 'musichub-xiaoai-'))
process.env.CONFIG_DIR = process.env.DATA_DIR = dir
const { publicAddress } = await import('../src/core/xiaoai/media.js')

test('Mina: QR exchange preserves numeric nonce and sends only service credentials to device APIs', async () => {
  const calls: string[] = []
  const client = new Mina(async (input, init) => {
    const url = new URL(String(input))
    calls.push(url.pathname)
    const cookie = new Headers(init?.headers).get('cookie') || ''
    if (url.pathname === '/pass/serviceLogin' && url.searchParams.get('sid') === 'mijia')
      return Response.json({ _sign: 'a', qs: 'b', callback: 'c' })
    if (url.pathname === '/longPolling/loginUrl')
      return Response.json({ qr: 'https://account.xiaomi.com/qr', lp: 'https://account.xiaomi.com/poll' })
    if (url.pathname === '/poll') return Response.json({ userId: 123, passToken: 'private' })
    if (url.searchParams.get('sid') === 'micoapi') {
      assert.match(cookie, /passToken=private/)
      return new Response(
        '&&&START&&&{"code":0,"location":"https://api2.mina.mi.com/sts","nonce":1234567890123456789,"ssecurity":"abc"}',
      )
    }
    assert.doesNotMatch(cookie, /private/)
    if (url.pathname === '/sts') {
      assert.equal(
        url.searchParams.get('clientSign'),
        createHash('sha1').update('nonce=1234567890123456789&abc').digest('base64'),
      )
      return new Response('', { status: 302, headers: { 'set-cookie': 'serviceToken=limited; Path=/' } })
    }
    assert.match(cookie, /serviceToken=limited/)
    return Response.json({ code: 0, data: [{ deviceID: 'a', alias: '书房', hardware: 'LX05', miotDID: 'secret' }] })
  })
  const qr = await client.start()
  const session = await client.poll(qr)
  assert.ok(session)
  assert.equal(session.refreshToken, 'private')
  assert.ok(session.tokenAt)
  const devices = await client.devices(session)
  assert.equal(devices[0]?.name, '书房')
  assert.doesNotMatch(JSON.stringify(devices), /secret/)
  assert.doesNotMatch(JSON.stringify(devices), /private/)
  assert.equal(calls.at(-1), '/admin/v2/device_list')
})

test('model-specific pushes use the exact ticket, cloud and device failures are not success', async () => {
  const url = 'http://nas/play/abc'
  const music = playCommand('LX05', url)
  assert.equal(music.method, 'player_play_music')
  assert.equal(JSON.parse(String(music.message.music)).payload.audio_items[0].stream.url, url)
  assert.equal(playCommand('other', url).message.url, url)
  for (const result of [{ code: 1 }, { code: 0, data: { code: 2 } }]) {
    const client = new Mina(async () => Response.json(result))
    await assert.rejects(client.command({ uid: '1', token: 'token', did: 'test' }, 'x', music))
  }
})

test('status accepts nested and string payloads without exposing a stream URL', async () => {
  const info = {
    status: '1',
    volume: '0',
    play_song_detail: {
      position: '22000',
      duration: 80000,
      song_name: '晴天',
      artist: '歌手',
      url: 'https://private',
    },
  }
  for (const value of [info, JSON.stringify(info)]) {
    const client = new Mina(async () => Response.json({ code: 0, data: JSON.stringify({ info: value }) }))
    const result = await client.command({ uid: '1', token: 't', did: 'a' }, 'device', {
      method: 'player_get_play_status',
      message: {},
    })
    assert.deepEqual(result, {
      status: 1,
      volume: 0,
      position: 22000,
      duration: 80000,
      title: '晴天',
      artist: '歌手',
    })
  }
})

test('conversation pages keep non-music interactions, multiple replies and no raw metadata', async () => {
  const client = new Mina(async (url) => {
    const cursor = new URL(String(url)).searchParams.get('timestamp')
    return Response.json({
      code: 0,
      data: JSON.stringify({
        hasMore: true,
        records: [
          { time: 200, query: '天气', answers: [{ tts: { text: '晴' } }, { type: 'AUDIO', url: 'private' }] },
          { time: 190, query: '打开灯', answers: cursor === '210' ? [] : undefined },
        ],
      }),
    })
  })
  const s = { uid: '1', token: 't', did: 'a' },
    d = { id: 'speaker', hardware: 'LX05', name: '客厅', presence: 'online' }
  assert.deepEqual(await client.conversations(s, d, 210), {
    rows: [
      { time: 200, query: '天气', replies: ['晴', '[音频回复]'], audio: true },
      { time: 190, query: '打开灯', replies: [], audio: false },
    ],
    next: 189,
  })
  assert.equal((await client.conversations(s, d, 189)).next, null)
})

test('network music relay excludes internal addresses', () => {
  for (const host of ['127.0.0.1', '10.1.1.1', '::ffff:192.168.1.1', '::1', '169.254.169.254', 'fc00::1'])
    assert.equal(publicAddress(host), false)
  assert.equal(publicAddress('1.1.1.1'), true)
})

test('resolve exact provider version with quality fallback; Navidrome requests MP3, no filesystem fallback', async (t) => {
  const { sourceEngine } = await import('../src/core/source-engine/index.js')
  const { library } = await import('../src/core/library/cache.js')
  const { navidromeClient } = await import('../src/core/navidrome/client.js')
  const { resolveMedia, readMedia } = await import('../src/core/xiaoai/media.js')
  const song = { songmid: 'original-id', name: 'original' } as any
  const attempts: string[] = []
  t.mock.method(sourceEngine, 'list', () => [
    { id: 's', status: 'ready', enabled: true, sources: { wy: { qualitys: ['128k', '320k'] } } },
  ])
  t.mock.method(
    sourceEngine,
    'getMusicUrlExact',
    async (_: string, platform: string, info: object, quality: string) => {
      attempts.push([platform, info === song, quality].join(':'))
      return quality === '320k' ? 'http://127.0.0.1/private' : 'https://cdn.example.com/track.mp3'
    },
  )
  const net = await resolveMedia({ kind: 'net', platform: 'wy', song })
  assert.equal(net.url, 'https://cdn.example.com/track.mp3')
  assert.deepEqual(attempts, ['wy:true:320k', 'wy:true:128k'])
  await assert.rejects(readMedia({ ...net, url: 'http://[::1]/private' }), /取流失败/)
  t.mock.getter(navidromeClient, 'configured', () => true)
  t.mock.method(library, 'peekSong', (id: string) => (id === 'local' ? { suffix: 'flac' } : undefined))
  t.mock.method(navidromeClient, 'streamUrl', (id: string) => 'http://navidrome/rest/stream?id=' + id)
  const local = await resolveMedia({ kind: 'nav', id: 'local' })
  assert.equal(new URL(local.url).searchParams.get('format'), 'mp3')
  assert.equal(local.online, false)
  await assert.rejects(resolveMedia({ kind: 'nav', id: 'missing' }))
})

test('both libraries → authenticated speaker commands → expiring GET/HEAD/Range without browser credentials', async (t) => {
  const { registerAuthGuard } = await import('../src/routes/auth.js')
  const { createSession } = await import('../src/core/auth/index.js')
  const { xiaoaiRoutes } = await import('../src/routes/xiaoai.js')
  const app = Fastify()
  t.after(() => app.close())
  registerAuthGuard(app)
  let clock = Date.now()
  const pushed: string[] = []
  const commands: any[] = []
  const resolved: any[] = []
  const instructions: string[] = []
  await app.register(xiaoaiRoutes, {
    dir,
    now: () => clock,
    mina: {
      start: async () => ({ did: 'test', image: 'mock', pollUrl: 'secret', expires: clock + 5000 }),
      poll: async () => ({
        uid: '1',
        did: 'test',
        token: 'secret',
        miot: { token: 'limited', ssecurity: 'private' },
      }),
      devices: async () => [{ id: 'home', name: '客厅', hardware: 'LX01', presence: 'online', miotDid: '12345678' }],
      execute: async (_s, speaker, text) => {
        instructions.push(speaker.id + ':' + text)
      },
      conversations: async (_s, _d, before = clock) => ({
        rows: [{ time: before - 2, query: '明天天气', replies: ['晴'], audio: false }],
        next: before - 3,
      }),
      command: async (_s, _d, cmd) => {
        commands.push(cmd)
        if (cmd.method === 'player_get_play_status')
          return { status: 1, position: 9000, duration: 210000, volume: 10 }
        if (cmd.message.url) pushed.push(new URL(String(cmd.message.url)).pathname)
        return { ok: true }
      },
    },
    search: async (keyword) => ({
      keyword,
      page: 1,
      results: [{ platform: 'kw', ok: true, total: 1, list: [{ songmid: '123', name: 'A' } as any] }],
    }),
    resolve: async (track) => {
      resolved.push(track)
      return { valid: () => true, online: track.kind === 'net', url: 'http://private/?token=secret', suffix: 'mp3' }
    },
    read: async (_, init) =>
      new Headers(init?.headers).has('range')
        ? new Response('ab', { status: 206, headers: { 'content-range': 'bytes 0-1/3' } })
        : new Response('abc'),
  })
  const api = '/api/v1/xiaoai'
  const headers = { cookie: `ro_sess=${createSession()}`, 'x-musichub-speaker': '1' }
  const post = (endpoint: string, payload: object) =>
    app.inject({ method: 'POST', url: api + endpoint, headers, payload })
  const command = (value: object) => post('/control', { device: 'home', ...value })
  assert.equal((await app.inject(api)).statusCode, 401)
  assert.equal(
    (await app.inject({ url: api + '/qr', method: 'POST', headers: { cookie: headers.cookie } })).statusCode,
    403,
  )
  const qr = (await post('/qr', {})).json()
  assert.ok(qr.id && !qr.pollUrl)
  assert.deepEqual((await post('/poll', { id: qr.id })).json(), { linked: true })
  assert.equal((await post('/address', { base: 'http://127.0.0.1' })).statusCode, 400)
  await post('/address', { base: 'http://nas:23330' })
  const devices = await app.inject({ url: api + '/devices', headers })
  assert.doesNotMatch(devices.body, /12345678|limited|private|secret/)
  assert.equal(devices.json().devices[0].textReady, true)
  for (const text of ['   ', 'x'.repeat(101), '一\n二', {}])
    assert.equal((await command({ action: 'text', text })).statusCode, 400)
  assert.equal((await command({ action: 'text', text: ' 今天天气 ' })).statusCode, 200)
  assert.deepEqual(instructions, ['home:今天天气'])
  assert.equal((await post('/conversations', { device: 'other' })).statusCode, 409)
  assert.equal((await post('/conversations', { device: 'home', before: -1 })).statusCode, 400)
  assert.equal(
    (await app.inject({ url: api + '/conversations', method: 'POST', payload: { device: 'home' } })).statusCode,
    401,
  )
  const conversations = await post('/conversations', { device: 'home', before: clock - 100 })
  assert.equal(conversations.headers['cache-control'], 'no-store')
  assert.equal(conversations.json().next, clock - 103)
  assert.equal(conversations.json().rows[0].query, '明天天气')
  assert.equal((await app.inject({ url: api + '/history', headers })).json().total, 0)
  assert.equal((await command({ action: 'push', url: 'http://localhost' })).statusCode, 400)
  assert.equal((await command({ action: 'volume', volume: 101 })).statusCode, 400)
  assert.equal((await command({ action: 'pause' })).statusCode, 200)
  assert.equal(commands[0].message.action, 'pause')
  assert.equal((await command({ action: 'push', navId: 'one' })).statusCode, 200)
  assert.deepEqual(resolved[0], { kind: 'nav', id: 'one' })
  assert.doesNotMatch(JSON.stringify(commands), /private|secret/)
  assert.equal((await app.inject({ method: 'HEAD', url: pushed[0] })).statusCode, 200)
  const part = await app.inject({ url: pushed[0], headers: { range: 'bytes=0-1' } })
  assert.equal(part.statusCode, 206)
  assert.equal(part.body, 'ab')
  const ref = (await app.inject({ url: '/api/v1/home/network?keyword=A', headers })).json().results[0].list[0].ref
  const pushedNet = await command({ action: 'push', ref, searchAt: clock - 500 })
  assert.equal(pushedNet.statusCode, 200)
  assert.equal(resolved[1].song.songmid, '123')
  assert.equal((await app.inject(pushed[0])).statusCode, 404)
  assert.equal((await app.inject(pushed[1])).body, 'abc')
  assert.equal((await command({ action: 'status' })).json().pushedTitle, 'A')
  await command({ action: 'volume', volume: 18 })
  const get = async (path: string) => (await app.inject({ url: api + path, headers })).json()
  assert.equal((await app.inject(api + '/history')).statusCode, 401)
  const list = await get('/history?q=A&kind=web')
  assert.equal(list.total, 1, JSON.stringify(list))
  assert.equal(list.rows[0].id, pushedNet.json().trace)
  assert.equal(list.rows[0].position, 9000)
  assert.equal((await get('/history?device=other')).total, 0)
  assert.equal((await get('/history?from=' + (clock + 1))).total, 0)
  const detail = await get('/history/' + list.rows[0].id)
  assert.match(JSON.stringify(detail), /首页搜索.*网络搜索.*临时链接.*小米云接受.*GET.*设备反馈.*18%/)
  assert.doesNotMatch(JSON.stringify(detail), /secret|private|speaker-media|https?:/)
  assert.equal((await post('/voice/import', { device: 'home' })).statusCode, 410)
  assert.equal((await get('/history?kind=voice')).total, 0)
  clock += 3600001
  assert.equal((await app.inject(pushed[1])).statusCode, 404)
  assert.equal((await command({ action: 'push', ref })).statusCode, 410)
  assert.equal((await get('/history')).rows[0].result, '推送失败')
  await post('/history/clear', {})
  assert.equal((await get('/history')).total, 0)
  await command({ action: 'push', navId: 'two' })
  await post('/unlink', {})
  assert.equal((await app.inject(pushed[2])).statusCode, 404)
  assert.equal((await get('/history')).total, 0)
})

for (const fallback of [false, true]) test(`voice takeover waits for GET and tracks the serving platform (broken local: ${fallback})`, async (t) => {
  const { library } = await import('../src/core/library/cache.js')
  const song = { id: 'missing-file', title: '晴天', artist: '周杰伦', suffix: 'mp3' }
  t.mock.method(library, 'getSongs', () => [song])
  t.mock.method(library, 'peekSong', () => song)
  let searches = 0
  let localReads = 0
  const { xiaoaiRoutes } = await import('../src/routes/xiaoai.js')
  const { createSession } = await import('../src/core/auth/index.js')
  const app = Fastify()
  t.after(() => app.close())
  const api = '/api/v1/xiaoai'
  const headers = { cookie: `ro_sess=${createSession()}`, 'x-musichub-speaker': '1' }
  const post = (path: string, payload: object) => app.inject({ method: 'POST', url: api + path, headers, payload })
  const get = async (path: string) => (await app.inject({ url: api + path, headers })).json()
  const old = { time: Date.now() - 5000, query: '播放晴天', replies: ['小爱播放'], audio: true }
  const rows = [old]
  let polls = 0
  const pushed: string[] = []
  const waitFor = async (fn: () => boolean) => {
    const end = Date.now() + 4000
    while (!fn() && Date.now() < end) await new Promise((r) => setTimeout(r, 10))
    assert.ok(fn(), `polls=${polls},pushes=${pushed.length}`)
  }
  await app.register(xiaoaiRoutes, {
    dir: join(dir, `takeover-${fallback}`),
    intervalMs: 25,
    mina: {
      start: async () => ({ did: 'test', image: 'mock', pollUrl: 'redacted', expires: Date.now() + 5000 }),
      poll: async () => ({ uid: 'optin', did: 'd', token: 'mock' }),
      devices: async () => ['room', 'other'].map((id) => ({ id, name: id, hardware: 'LX01', presence: 'online' })),
      conversations: async () => {
        polls++
        return { rows: [...rows], next: null }
      },
      command: async (_s, device, cmd) => {
        assert.equal(device, 'room')
        pushed.push(new URL(String(cmd.message.url)).pathname)
        return { ok: true }
      },
    },
    search: async (keyword) => ({
      keyword,
      page: ++searches,
      results: [
        { platform: 'kw', ok: true, total: 1, list: [{ name: '晴天', singer: '周杰伦', songmid: '123' } as any] },
      ],
    }),
    resolve: async (track) => ({ valid: () => true, online: track.kind === 'net', url: 'https://example.com/test', suffix: 'mp3' }),
    read: async (media) => new Response(media.online ? 'abc' : ++localReads === 1 ? 'probe' : ''),
  })
  const qr = (await post('/qr', {})).json()
  await post('/poll', { id: qr.id })
  const devices = await get('/devices')
  assert.equal(devices.devices[0].takeover.enabled, false)
  const enable = { device: 'room', enabled: true, priority: fallback ? 'local' : 'network' }
  assert.equal((await post('/takeover', enable)).statusCode, 409)
  await post('/address', { base: 'http://nas:23330' })
  assert.equal(polls, 0)
  assert.equal((await post('/takeover', enable)).statusCode, 200)
  await waitFor(() => polls >= 2)
  assert.equal(pushed.length, 0)
  rows.unshift({ ...old, time: Date.now(), audio: false })
  await waitFor(() => pushed.length === 1)
  const view = async (device = 'room') => (await post('/conversations', { device })).json().rows
  const [waiting, native] = await view()
  assert.equal(waiting.origin, 'unknown')
  assert.ok(waiting.trace)
  assert.equal(native.origin, 'xiaomi')
  assert.equal(native.trace, undefined)
  assert.equal(searches, fallback ? 0 : 1)
  await app.inject({ method: 'HEAD', url: pushed[0] })
  assert.equal((await get('/history/' + waiting.trace)).source, '待确认')
  assert.equal(searches, fallback ? 0 : 1)
  assert.equal((await view())[0].origin, 'unknown')
  const streams = await Promise.all([app.inject(pushed[0]), app.inject(pushed[0])])
  assert.deepEqual(streams.map((r) => r.body), ['abc', 'abc'])
  const [linked] = await view()
  assert.equal(linked.origin, 'hub')
  assert.equal((await view('other'))[0].trace, undefined)
  const playback = await get('/history/' + linked.trace)
  assert.equal(playback.kind, 'takeover')
  assert.equal(playback.source, 'kw')
  assert.equal(playback.fetched, true)
  assert.equal(searches, 1)
  assert.equal(pushed.length, 1)
  if (fallback) assert.match(JSON.stringify(playback.events), /Navidrome 取流失败/)
  assert.equal(playback.title, '晴天')
  assert.doesNotMatch(JSON.stringify(playback), /小爱播放|播放晴天/)
  assert.equal((await get('/history')).total, 1)
  await post('/takeover', { ...enable, enabled: false })
  assert.equal((await get('/devices')).devices[0].takeover.enabled, false)
  assert.equal((await app.inject(pushed[0])).body, 'abc')
  await post('/history/clear', {})
  assert.equal((await view())[0].trace, undefined)
  await post('/unlink', {})
})

test('trace history survives reopening, isolates accounts, and expires after 90 days', async () => {
  const { speakerHistory } = await import('../src/core/xiaoai/history.js')
  let clock = Date.now()
  const speaker = { id: 's', name: '书房', hardware: 'LX05', presence: 'online' }
  const original = speakerHistory(() => clock)
  const { initDb } = await import('../src/core/db/index.js')
  const legacy = original.begin('alice', speaker, '小米语音', '旧版导入', '')
  initDb().prepare("UPDATE speaker_history SET kind='voice' WHERE id=?").run(legacy)
  assert.equal(original.list('alice', {}).total, 0)
  const id = original.begin('alice', speaker, 'Navidrome', '晴天', '周杰伦')
  original.record(id, '取链失败 · https://example.com/private?token=secret', '推送失败', true)
  const reopened = speakerHistory(() => clock)
  assert.equal(reopened.detail('alice', id)?.result, '推送失败')
  assert.doesNotMatch(JSON.stringify(reopened.detail('alice', id)), /secret|example/)
  assert.equal(reopened.detail('bob', id), undefined)
  assert.equal(reopened.list('bob', {}).total, 0)
  clock += 91 * 86400000
  reopened.prune()
  assert.equal(reopened.list('alice', {}).total, 0)
})
