import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as flush } from 'node:timers/promises'
import test, { type TestContext } from 'node:test'
import type { Track } from '../src/core/xiaoai/media.js'
import type { TakeoverOptions } from '../src/core/xiaoai/takeover.js'

process.env.CONFIG_DIR = process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'hub-takeover-'))
const { Takeover, isMusic, networkFallback } = await import('../src/core/xiaoai/takeover.js')
const songs = () => [
  { id: 'movie', title: '晴天', artist: '周杰伦', suffix: 'mp4' },
  { id: 'cover', title: '晴天', artist: '其他' },
  { id: 'live', title: '晴天 (Live)', artist: '周杰伦' },
  { id: 'studio', title: '晴天', artist: '周杰伦' },
  { id: 'next', title: '稻香', artist: '周杰伦' },
  { id: 'de', title: '我的歌声里', artist: '曲婉婷' },
]
const search: TakeoverOptions['search'] = async (keyword) => ({
  keyword,
  page: 1,
  results: [
    {
      platform: 'kw',
      ok: true,
      total: 1,
      list: [{ name: '晴天', singer: '周杰伦', songmid: 1, source: 'kw', types: [], _types: {} }],
    },
    {
      platform: 'wy',
      ok: true,
      total: 1,
      list: [{ name: '晴天', singer: '周杰伦', songmid: 2, source: 'wy', types: [], _types: {} }],
    },
  ],
})
const key = (track: Track) => (track.kind === 'nav' ? track.id : track.platform)
function setup(t: TestContext, extras: Partial<TakeoverOptions> = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100000 })
  const played: string[] = []
  const engine = new Takeover({
    poll: async () => [],
    songs,
    search,
    intervalMs: 100,
    play: async (_, track) => {
      played.push(key(track))
      return true
    },
    ...extras,
  })
  t.after(() => engine.close())
  const tick = async (ms = 100) => {
    t.mock.timers.tick(ms)
    await flush()
  }
  engine.start('a')
  return { engine, played, tick }
}

test('only bounded music utterances qualify, not smart home, media or questions', () => {
  for (const q of [
    '小爱同学，播放周杰伦的《晴天》',
    '请帮我播放一首稻香',
    '放一首晴天',
    '我想听夜曲',
    '随机播放',
    '播放周杰伦的歌',
    '下一首',
    '上一首',
  ])
    assert.ok(isMusic(q), q)
  for (const q of [
    '小爱同学',
    '开灯',
    '放松一下',
    '我想听你讲个笑话',
    '我想听明天的天气预报',
    '播放新闻',
    '播放睡前故事',
    '播放视频',
    '播放电影',
    '播放客厅摄像头',
    '播放下一集',
    '播放空调温度',
    '播放音乐然后打开灯',
    '播放https://example.com',
    '晴天',
    '播放',
    '播放歌曲吗',
    '停止播放',
  ])
    assert.ok(!isMusic(q), q)
})

test('exact artist and title win, video and wrong singer excluded, local hits avoid network', async (t) => {
  let queries = 0
  const { engine, played } = setup(t, {
    search: async (q) => {
      queries++
      return search(q)
    },
  })
  assert.equal(await engine.command('a', '小爱同学，请播放周杰伦的《晴天》'), true)
  assert.equal(await engine.command('a', '播放我的歌声里'), true)
  assert.equal(queries, 0)
  assert.deepEqual(played, ['studio', 'de'])
  assert.equal(await engine.command('a', '播放林俊杰的晴天'), false)
  assert.equal(queries, 1)
  assert.equal(await engine.advance('a'), false)
})

test('defer local variants until exact network tracks fail, but honor explicit versions', async (t) => {
  const events: string[] = []
  const { engine, played } = setup(t, {
    songs: () => [songs()[1], songs()[2], { id: 'alt', artist: '周杰伦', title: '晴天 - 伴奏版' }],
    step: (_, label) => events.push(label),
  })
  assert.ok(await engine.command('a', '播放周杰伦的晴天'))
  assert.deepEqual(played, ['wy'])
  assert.match(events[0], /个人曲库.*其他版本/)
  assert.match(events[1], /网络曲库.*匹配/)
  assert.ok(await engine.command('a', '播放周杰伦唱的晴天 Live'))
  assert.ok(await engine.command('a', '播放周杰伦的晴天伴奏版'))
  assert.deepEqual(played, ['wy', 'live', 'alt'])
  assert.equal(engine.state('a').queueSize, 1)
})

test('failed search is reported without provider secrets; local cover remains a last resort', async (t) => {
  const failures: string[] = []
  const { engine, played } = setup(t, {
    songs: () => [{ id: 'cover', artist: '其他', title: '晴天（翻唱）' }],
    search: async () => { throw Error('provider secret') },
    step: (_, label, bad) => { if (bad) failures.push(label) },
  })
  assert.ok(await engine.command('a', '播放晴天'))
  assert.deepEqual(played, ['cover'])
  assert.deepEqual(failures, ['网络曲库搜索失败'])
})

test('network retry only accepts matching single songs, not other singers, transport or queue intents', async () => {
  const signal = new AbortController().signal
  const queries: string[] = []
  const lookup = async (term: string) => { queries.push(term); return search(term) }
  for (const query of ['播放周杰伦的歌', '随机播放', '下一首', '停止播放'])
    assert.deepEqual(await networkFallback(query, lookup, signal), [])
  assert.deepEqual(queries, [])
  assert.deepEqual(await networkFallback('播放林俊杰唱的晴天', lookup, signal), [])
  assert.deepEqual(await networkFallback('播放周杰伦的晴天 Live', lookup, signal), [])
  assert.deepEqual((await networkFallback('播放周杰伦的《晴天》', lookup, signal)).map(key), ['wy', 'kw'])
  assert.equal(queries.at(-1), '周杰伦 晴天')
  await assert.rejects(networkFallback('播放晴天', lookup, AbortSignal.abort()))
  assert.equal(queries.length, 3)
})

test('成全: rotate exact hits across platforms before duplicates or live versions', async () => {
  const lookup: TakeoverOptions['search'] = async (keyword) => ({
    keyword, page: 1,
    results: (['kw', 'kg', 'tx', 'wy', 'mg'] as const).map((platform) => ({
      platform, ok: true, total: 7,
      list: ['江辰', '刘若英', '刘若英', '林宥嘉', '金钰儿', '井胧', '赵传'].map((singer, songmid) => ({
        name: songmid === 0 && platform !== 'kw' ? '成全 (Live)' : '成全',
        singer, songmid, source: platform, types: [], _types: {},
      })),
    })),
  })
  const signal = new AbortController().signal
  const list = await networkFallback('播放成全', lookup, signal)
  assert.deepEqual(list.map(key), ['wy', 'tx', 'kg', 'kw', 'mg', 'wy'])
  assert.ok(list.every((t) => t.kind === 'net' && t.song.name === '成全'))
  assert.deepEqual((await networkFallback('播放刘若英的成全', lookup, signal)).map(key), ['wy', 'tx', 'kg', 'kw', 'mg'])
})

test('resolution failures try the next source; ambiguous device failures never replay', async (t) => {
  const calls: string[] = []
  let failed = 0,
    started = 0
  const { engine } = setup(t, {
    songs: () => [songs()[3]],
    started: () => {
      started++
    },
    miss: () => {
      failed++
    },
    play: async (_, track) => {
      calls.push(key(track))
      if (calls.length === 4) throw Error('unknown delivery')
      return key(track) === 'kw'
    },
  })
  assert.ok(await engine.command('a', '播放周杰伦的晴天'))
  assert.deepEqual(calls, ['studio', 'wy', 'kw'])
  assert.equal(await engine.advance('a'), false)
  engine.start('b', 'net')
  assert.equal(await engine.command('b', '播放晴天'), false)
  assert.deepEqual(calls, ['studio', 'wy', 'kw', 'wy'])
  assert.deepEqual([started, failed], [2, 1])
})

test('artist queue, manual next/previous, automatic continuation, stop and per-device isolation', async (t) => {
  const { engine, played } = setup(t, { songs: () => songs().slice(3) })
  assert.ok(await engine.command('a', '播放周杰伦的歌'))
  assert.equal(engine.state('a').queueSize, 2)
  assert.ok(await engine.command('a', '下一首'))
  assert.ok(await engine.command('a', '上一首'))
  assert.ok(await engine.advance('a'))
  assert.equal(await engine.advance('a'), false)
  engine.start('b')
  assert.equal(await engine.command('b', '下一首'), false)
  assert.deepEqual(played, ['studio', 'next', 'studio', 'next'])
  await engine.command('a', '随机播放音乐')
  assert.equal(engine.state('a').queueSize, 3)
  await engine.command('a', '小爱同学，停止播放')
  assert.equal(engine.state('a').queueSize, 0)
  assert.equal(await engine.advance('a'), false)
})

test('first successful poll establishes watermark, old/same rows ignored, newest utterance wins', async (t) => {
  let rows = [{ time: 99999, query: '播放稻香', audio: true }]
  let polls = 0
  const { engine, played, tick } = setup(t, {
    poll: async () => {
      if (!polls++) throw Error('offline')
      return rows
    },
  })
  await tick(0)
  assert.equal(engine.state('a').ready, false)
  assert.equal(engine.state('a').failures, 1)
  await tick(100)
  assert.equal(polls, 1)
  await tick(100)
  assert.equal(engine.state('a').ready, true)
  assert.deepEqual(played, [])
  rows = [
    { time: 100210, query: '播放稻香', audio: true },
    { time: 100220, query: '打开灯', audio: false },
  ]
  await tick()
  assert.deepEqual(played, [])
  rows = [{ time: 100320, query: '播放周杰伦的晴天', audio: true }]
  await tick()
  await tick()
  assert.deepEqual(played, ['studio'])
  rows = [{ time: 100530, query: '播放稻香', audio: true }]
  await tick(60000)
  assert.deepEqual(played, ['studio'])
  engine.stop('a')
  assert.equal(engine.state('a').running, false)
  const done = polls
  await tick(1000)
  assert.equal(polls, done)
})

test('voice trace keeps original time, text and signal; search failure falls back to Navidrome', async (t) => {
  const query = '小爱同学，播放周杰伦的《晴天》'
  const rows: { query: string; time: number }[] = []
  const observed: unknown[] = []
  const { engine, tick } = setup(t, {
    poll: async (device) => (device === 'b' ? rows : []),
    search: async () => {
      throw Error('provider unavailable')
    },
    started: (_, ctx) => observed.push(ctx),
    play: async (_, track, ctx) => {
      observed.push(ctx, key(track))
      return false
    },
    miss: (_, ctx) => observed.push(ctx),
  })
  engine.start('b', 'net')
  await tick(0)
  rows.push({ time: 100050, query })
  await tick()
  const ctx = observed[0] as { query: string; time: number; trigger: string }
  assert.deepEqual([ctx.query, ctx.time, ctx.trigger], [query, 100050, 'voice'])
  assert.deepEqual(observed, [ctx, ctx, 'studio', ctx, 'live', ctx])
  assert.strictEqual(observed.at(-1), ctx)
})

test('a fresh stop interrupts an unresolved voice takeover even if a subsequent query is unrelated', async (t) => {
  let signal: AbortSignal | undefined
  const rows: { query: string; time: number }[] = []
  const { engine, tick } = setup(t, {
    poll: async () => rows,
    play: async (_, __, ctx) => {
      signal = ctx.signal
      return new Promise(() => {})
    },
  })
  await tick(0)
  rows.push({ time: 100030, query: '播放稻香' })
  await tick()
  assert.equal(signal?.aborted, false)
  rows.push({ time: 100115, query: '停止播放' }, { time: 100130, query: '今天天气' })
  await tick()
  assert.equal(signal?.aborted, true)
  assert.equal(await engine.advance('a'), false)
})

test('hung polls are serialized, timed out, and aborted on close', async (t) => {
  const signals: AbortSignal[] = []
  const { engine, tick } = setup(t, {
    pollTimeoutMs: 500,
    poll: async (_, signal) => {
      signals.push(signal)
      return new Promise(() => {})
    },
  })
  await tick(0)
  await tick(400)
  assert.equal(signals.length, 1)
  await tick(100)
  assert.equal(signals[0].aborted, true)
  assert.equal(engine.state('a').failures, 1)
  await tick(200)
  assert.equal(signals.length, 2)
  engine.close()
  assert.equal(signals[1].aborted, true)
})

test('stop, reset and deadline prevent delayed search results from being pushed', async (t) => {
  let release!: () => void
  const { engine, tick, played } = setup(t, {
    songs: () => [],
    timeoutMs: 500,
    search: async (q) => {
      await new Promise<void>((resolve) => {
        release = resolve
      })
      return search(q)
    },
  })
  for (const action of ['reset', 'deadline', 'stop']) {
    const task = engine.command('a', '播放晴天')
    await flush()
    if (action === 'deadline') await tick(501)
    else if (action === 'reset') engine.reset('a')
    else engine.stop('a')
    assert.equal(await task, false)
    release()
    await flush()
    assert.deepEqual(played, [])
  }
})
