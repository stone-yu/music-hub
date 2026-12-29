import type { FastifyInstance } from 'fastify'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { DATA_DIR, config } from '../core/config.js'
import { speakerEnabled } from '../core/auth/index.js'
import { hasWebSession, isKeyCall } from './auth.js'
import { proxyMediaStream } from '../core/media-stream.js'
import { searchService, ALL_PLATFORMS } from '../core/search/index.js'
import {
  Mina,
  playCommand,
  SpeakerError,
  SpeakerReauthError,
  SpeakerUnauthorizedError,
  type Pairing,
  type Session,
  type Speaker,
} from '../core/xiaoai/mina.js'
import { readMedia, resolveMedia, type Track, type Media } from '../core/xiaoai/media.js'
import { library } from '../core/library/cache.js'
import { speakerHistory, type Filter } from '../core/xiaoai/history.js'
import { supportsText } from '../core/xiaoai/miot.js'
import { Takeover, isMusic, networkFallback, type TakeoverContext } from '../core/xiaoai/takeover.js'

const key = () => randomBytes(24).toString('hex')
const api = '/api/v1/xiaoai'
const clientRoutes = new Set([
  `GET ${api}`, `GET ${api}/devices`, `GET ${api}/history`, `GET ${api}/history/:id`,
  `POST ${api}/control`, `POST ${api}/takeover`, `POST ${api}/conversations`,
])
type Preference = { device: string; enabled: boolean; priority: 'local' | 'network' }
type State = { base: string; session?: Session; takeover?: Preference[] }
type Options = {
  dir?: string
  mina?: Pick<Mina, 'start' | 'poll' | 'devices' | 'command'> &
    Partial<Pick<Mina, 'conversations' | 'execute' | 'refresh'>>
  search?: typeof searchService.searchAggregate
  resolve?: typeof resolveMedia
  read?: typeof readMedia
  now?: () => number
  intervalMs?: number
}

function baseUrl(raw: unknown) {
  if (typeof raw !== 'string' || raw.length > 512) return
  try {
    const u = new URL(raw)
    if (
      !['http:', 'https:'].includes(u.protocol) ||
      u.username ||
      u.password ||
      u.search ||
      u.hash ||
      /^(localhost\.?|127\..*|0\.0\.0\.0|\[::1?\])$/i.test(u.hostname)
    )
      return
    return u.href.replace(/\/+$/, '')
  } catch {
    return
  }
}

export async function xiaoaiRoutes(app: FastifyInstance, options: Options = {}) {
  const {
    dir = DATA_DIR,
    mina = new Mina(),
    search = searchService.searchAggregate,
    resolve = resolveMedia,
    read = readMedia,
    now = Date.now,
  } = options
  const file = path.join(dir, 'xiaoai.json')
  let state: State = { base: '' }
  try {
    if (existsSync(file)) state = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    app.log.warn('无法读取小爱音箱配置')
  }
  let pairing: (Pairing & { id: string }) | undefined
  let speakers: Speaker[] = []
  const tracks = new Map<string, { value: Track; until: number }>()
  const store = speakerHistory(now)
  // A late progress update must not break the stream or crash a background observer.
  const history = {
    ...store,
    record(...args: Parameters<typeof store.record>) {
      try {
        store.record(...args)
      } catch {
        app.log.warn('小爱音箱流转记录写入失败')
      }
    },
  }
  type Ticket = {
    source: string
    fallback?: string
    opening?: Promise<void>
    pushedTitle?: string
    media: Media
    device: string
    until: number
    fetched: boolean
    trace: string
    timer?: NodeJS.Timeout
    playing?: boolean
    ended?: boolean
    attempts: number
    queue?: boolean
    remaining?: number
  }
  const tickets = new Map<string, Ticket>()
  function drop(key: string, reason: string) {
    const ticket = tickets.get(key)
    if (!ticket) return
    tickets.delete(key)
    clearTimeout(ticket.timer)
    history.record(ticket.trace, reason, ticket.ended ? undefined : !ticket.fetched ? '未收到取流' : reason)
  }
  async function status(session: Session, device: string, ticket?: Ticket) {
    const res = await withAuth(session, (s) =>
      mina.command(s, device, { method: 'player_get_play_status', message: {} }),
    )
    if (session !== state.session) throw new SpeakerError('账号已变更，请刷新设备')
    if (ticket && !ticket.ended && [...tickets.values()].includes(ticket) && res.status !== undefined) {
      const label = ['已停止', '播放中', '已暂停', '空闲'][res.status] || '未知'
      if (ticket.fetched && res.status === 1) ticket.playing = true
      if (res.status === 1 && res.duration && res.position != null) ticket.remaining = res.duration - res.position
      if (ticket.playing && (res.status === 0 || res.status === 3)) ticket.ended = true
      history.record(
        ticket.trace,
        `设备反馈 · ${label}`,
        ticket.fetched ? `设备${label}` : undefined,
        false,
        ticket.fetched && !ticket.ended ? res.position : undefined,
        ticket.fetched && res.duration ? res.duration : undefined,
      )
      if (
        ticket.ended &&
        ticket.queue &&
        !active.has(device) &&
        ticket.remaining != null &&
        ticket.remaining >= 0 &&
        ticket.remaining <= 12000
      ) {
        ticket.queue = false
        void engine.advance(device).catch(() => history.record(ticket.trace, '自动续播未完成', undefined, true))
      }
    }
    return res
  }
  function observe(token: string, session: Session) {
    const t = tickets.get(token)
    if (!t || t.ended || t.until <= now()) return
    t.timer = setTimeout(
      async () => {
        if (tickets.get(token) !== t || t.ended || t.until <= now()) return
        if (!t.fetched && ++t.attempts >= 3) {
          history.record(t.trace, '未收到音频 GET，请检查取歌地址或推流方式', '未收到取流', true)
          return
        }
        if (t.fetched && !t.playing && ++t.attempts >= 8) {
          history.record(t.trace, '未确认设备播放，停止自动查询', '播放未确认')
          return
        }
        try {
          await status(session, t.device, t)
        } catch {
          if (tickets.has(token)) history.record(t.trace, '设备状态查询失败', undefined, true)
        }
        observe(token, session)
      },
      t.queue && t.playing && t.remaining != null
        ? Math.max(2000, Math.min(t.remaining - 5000, 30000))
        : t.playing
          ? 30000
          : 10000,
    ).unref()
  }
  const active = new Set<string>()
  function write(next: State) {
    mkdirSync(dir, { recursive: true })
    const tmp = file + '.' + key()
    writeFileSync(tmp, JSON.stringify(next), { mode: 0o600, flag: 'wx' })
    renameSync(tmp, file)
  }
  function save(next: State, preferencesOnly = false) {
    write(next)
    if (preferencesOnly) {
      state.takeover = next.takeover
      return
    }
    for (const id of running) engine.stop(id)
    running.clear()
    state = next
    for (const k of tickets.keys()) drop(k, '配置变更，链接失效')
    synchronize()
  }
  const REAUTH_MESSAGE = '小米授权已失效，请重新扫码'
  let refreshing: Promise<Session> | undefined
  function markReauth(session: Session) {
    if (state.session !== session || session.reauth) return
    session.reauth = true
    // Xiaomi explicitly rejected the credentials. Drop them at rest instead of keeping unusable secrets.
    session.token = ''
    delete session.refreshToken
    delete session.miot
    delete session.cUserId
    try {
      write(state)
    } catch {
      app.log.warn('小爱音箱授权状态保存失败')
    }
    app.log.warn('小爱音箱授权已失效，需要重新扫码')
    for (const id of running) engine.stop(id)
    running.clear()
    clearTimeout(retry)
    retry = undefined
  }
  async function refreshSession(session: Session): Promise<Session> {
    if (state.session !== session) throw new SpeakerError('账号已变更，请刷新设备')
    if (session.reauth || !session.refreshToken || !mina.refresh) {
      markReauth(session)
      throw new SpeakerReauthError(REAUTH_MESSAGE)
    }
    if (!refreshing) {
      refreshing = (async () => {
        try {
          let next: Session
          try {
            next = await mina.refresh!(session)
          } catch (err) {
            if (err instanceof SpeakerReauthError) markReauth(session)
            throw err
          }
          if (state.session !== session || session.reauth) throw new SpeakerError('账号已变更，请刷新设备')
          if (next.uid !== session.uid || next.did !== session.did) throw new SpeakerError('账号已变更，请刷新设备')
          const merged: Session = { ...next }
          delete merged.reauth
          // Persist first, but keep working in memory if the disk is temporarily unavailable.
          try {
            write({ ...state, session: merged })
          } catch {
            app.log.warn('小爱音箱刷新凭据保存失败')
          }
          Object.assign(session, merged)
          delete session.reauth
          app.log.info('小爱音箱授权已自动续期')
          return session
        } finally {
          refreshing = undefined
        }
      })()
    }
    return refreshing
  }
  async function withAuth<T>(session: Session, operation: (session: Session) => Promise<T>): Promise<T> {
    if (session.reauth) throw new SpeakerReauthError(REAUTH_MESSAGE)
    try {
      return await operation(session)
    } catch (err) {
      if (!(err instanceof SpeakerUnauthorizedError)) throw err
      const next = await refreshSession(session)
      try {
        return await operation(next)
      } catch (retryErr) {
        if (retryErr instanceof SpeakerUnauthorizedError) {
          markReauth(session)
          throw new SpeakerReauthError(REAUTH_MESSAGE)
        }
        throw retryErr
      }
    }
  }
  function expire() {
    if (pairing && pairing.expires <= now()) pairing = undefined
    for (const [k, t] of tracks) if (t.until <= now()) tracks.delete(k)
    for (const [k, t] of tickets) if (t.until <= now() || !t.media.valid()) drop(k, '取歌链接失效')
  }
  const sweep = setInterval(expire, 60000).unref()
  const prune = setInterval(() => {
    try {
      history.prune()
    } catch {
      app.log.warn('音箱记录清理失败')
    }
  }, 3600000).unref()
  app.addHook('onClose', async () => {
    closed = true
    engine.close()
    clearTimeout(retry)
    clearInterval(sweep)
    clearInterval(prune)
    for (const k of tickets.keys()) drop(k, '服务关闭')
  })
  function revoke(device: string, keep = '') {
    for (const [k, t] of tickets) if (t.device === device && k !== keep) drop(k, keep ? '已切歌' : '停止指令已送达')
  }
  async function dispatch(
    session: Session,
    speaker: Speaker,
    trace: string,
    media: Media,
    pushedTitle: string,
    source: string,
    mode = 'auto',
    queue = false,
    fallback?: string,
  ) {
    if (session !== state.session || !media.valid() || closed || !state.base)
      throw new SpeakerError('配置已变更，请重新推送')
    const device = speaker.id,
      token = key()
    const command = playCommand(speaker.hardware, `${state.base}/speaker-media/${token}.mp3`, mode)
    history.record(trace, '生成单曲临时链接 · 1 小时')
    history.record(trace, `请求小米云 · ${command.method}`)
    const next: Ticket = {
      source,
      fallback,
      media,
      device,
      until: now() + 3600000,
      fetched: false,
      trace,
      attempts: 0,
      pushedTitle,
      queue,
    }
    tickets.set(token, next)
    try {
      await withAuth(session, (s) => mina.command(s, device, command))
    } catch (err) {
      tickets.delete(token)
      throw err
    }
    if (!tickets.has(token)) throw new SpeakerError('配置已变更，请重新推送')
    history.record(trace, '小米云接受指令', next.fetched ? undefined : '等待取流')
    revoke(device, token)
    observe(token, session)
    return { ok: true, trace }
  }

  let closed = false,
    retry: NodeJS.Timeout | undefined
  const runs = new WeakMap<AbortSignal, { trace: string; sent: boolean }>()
  const enabled = (id: string) => state.takeover?.find((p) => p.device === id && p.enabled)
  function target(device: string, signal: AbortSignal) {
    const session = state.session,
      speaker = speakers.find((d) => d.id === device)
    if (signal.aborted || !session || !speaker || !enabled(device) || !config.auth.enabled || closed || !state.base)
      throw new SpeakerError('语音接管已停止')
    return { session, speaker }
  }
  function runFor(device: string, ctx: TakeoverContext) {
    const { session, speaker } = target(device, ctx.signal)
    let run = runs.get(ctx.signal)
    if (!run) {
      const trace = history.begin(
        session.uid,
        speaker,
        '音乐搜索',
        '等待匹配',
        '',
        undefined,
        ctx.trigger === 'auto' ? 'auto' : ctx,
      )
      run = { trace, sent: false }
      runs.set(ctx.signal, run)
      ctx.signal.addEventListener(
        'abort',
        () => {
          if (!run?.sent) history.record(trace, '请求过期或被新操作取消', '已取消')
        },
        { once: true },
      )
    }
    return { session, speaker, run }
  }
  const engine = new Takeover({
    now,
    intervalMs: options.intervalMs,
    search,
    poll: async (device, signal) => {
      const { session, speaker } = target(device, signal)
      if (!mina.conversations) throw new SpeakerError('无法读取对话')
      const { rows } = await withAuth(session, (s) => mina.conversations!(s, speaker, now(), signal))
      return rows
    },
    started(device, ctx) {
      runFor(device, ctx)
    },
    step(ctx, label, bad) {
      const run = runs.get(ctx.signal)
      if (run && !ctx.signal.aborted) history.record(run.trace, label, undefined, bad)
    },
    miss(_device, ctx) {
      const run = runs.get(ctx.signal)
      if (run && !run.sent) {
        run.sent = true
        history.matched(run.trace, '音乐搜索', '未匹配到可播放歌曲', '')
        history.record(run.trace, '没有可用歌曲，不打断小爱原生播放', '未接管', true)
      }
    },
    async play(device, track, ctx) {
      const { session, speaker, run } = runFor(device, ctx)
      const local = track.kind === 'nav' ? library.peekSong(track.id) : undefined
      const source = track.kind === 'net' ? track.platform : 'Navidrome'
      const title = track.kind === 'net' ? track.song.name : local?.title
      const artist = track.kind === 'net' ? track.song.singer : local?.artist
      const label = [title, artist].filter(Boolean).join(' · ')
      history.record(run.trace, `尝试 ${source} · ${label}`)
      let media: Media
      try {
        media = await resolve(track, (label, bad) => {
          if (!ctx.signal.aborted) history.record(run.trace, label, undefined, bad)
        })
      } catch {
        if (!ctx.signal.aborted) history.record(run.trace, `${source} 取链失败，继续匹配`, undefined, true)
        return false
      }
      target(device, ctx.signal)
      if (!media.valid()) return false
      run.sent = true
      if (active.has(device)) {
        history.record(run.trace, '设备正在处理其他指令', '未接管', true)
        throw new SpeakerError('设备忙')
      }
      active.add(device)
      try {
        history.matched(run.trace, source, title || '未知歌曲', artist || '')
        const fallback = local?.title && enabled(device)?.priority === 'local'
          ? `播放${artist ? artist + '的' : ''}${local.title}` : undefined
        await dispatch(session, speaker, run.trace, media, label, source, 'auto', true, fallback)
        return true
      } catch (err) {
        history.record(run.trace, err instanceof SpeakerError ? err.message : '小米云指令失败', '推送失败', true)
        throw err
      } finally {
        active.delete(device)
      }
    },
  })
  const running = new Set<string>()
  function synchronize() {
    const desired = (state.takeover || []).filter(
      (p) =>
        p.enabled &&
        state.session &&
        !state.session.reauth &&
        state.base &&
        config.auth.enabled &&
        !closed &&
        speakers.some((s) => s.id === p.device),
    )
    for (const id of running)
      if (!desired.some((p) => p.device === id)) {
        engine.stop(id)
        running.delete(id)
      }
    for (const p of desired)
      if (!engine.state(p.device)?.running) {
        engine.start(p.device, p.priority === 'network' ? 'net' : 'nav')
        running.add(p.device)
      }
  }
  function preference(device: string) {
    const pref = state.takeover?.find((p) => p.device === device),
      health = engine.state(device)
    return {
      enabled: !!pref?.enabled,
      priority: pref?.priority || 'local',
      status: !pref?.enabled
        ? '未开启'
        : health?.failures
          ? '读取失败，正在重试'
          : health?.ready
            ? '正在接收新点歌'
            : '正在同步最新对话',
    }
  }
  async function resume() {
    const session = state.session
    if (
      !session ||
      session.reauth ||
      !config.auth.enabled ||
      !state.base ||
      !state.takeover?.some((p) => p.enabled) ||
      closed
    )
      return
    try {
      const found = await withAuth(session, (s) => mina.devices(s))
      if (session !== state.session || closed) return
      speakers = found
      synchronize()
    } catch {
      if (!closed && session === state.session && !session.reauth) retry = setTimeout(resume, 60000).unref()
    }
  }
  void resume()
  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof SpeakerError) return reply.code(502).send({ error: err.message })
    return reply.code(502).send({ error: '操作失败，请检查服务连接和配置后重试' })
  })

  // Use opaque search handles so a browser can never supply an upstream URL.
  app.get<{ Querystring: { keyword?: string } }>('/api/v1/home/network', async (req, reply) => {
    const q = req.query.keyword
    if (typeof q !== 'string' || !q.trim() || q.length > 150)
      return reply.code(400).send({ error: '请填写搜索词（最多 150 字）' })
    const { results } = await search(q.trim(), 1, ALL_PLATFORMS, 20)
    expire()
    reply.header('Cache-Control', 'no-store')
    return {
      results: results.map(({ platform, ok, list }) => ({
        platform,
        ok,
        list: list.slice(0, 20).map((song) => {
          if (tracks.size >= 4000) tracks.delete(tracks.keys().next().value!)
          const ref = key()
          tracks.set(ref, { value: { kind: 'net', platform, song }, until: now() + 1800000 })
          return { song, ref }
        }),
      })),
    }
  })

  // Do not confirm a source on headers alone: an empty or broken first read
  // can still be replaced before any bytes have reached the speaker.
  async function openAudio(media: Media, init: RequestInit) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 8000).unref()
    try {
      const signal = init.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal
      const response = await read(media, { ...init, signal })
      if (response.status === 416) return response
      if (!response.ok || !response.body) {
        await response.body?.cancel()
        throw new Error('音频响应不可用')
      }
      const reader = response.body.getReader()
      let first = await reader.read()
      while (!first.done && !first.value.length) first = await reader.read()
      if (first.done) throw new Error('音频为空')
      const body = new ReadableStream<Uint8Array>({
        start(stream) { stream.enqueue(first.value) },
        async pull(stream) {
          const chunk = await reader.read()
          if (chunk.done) stream.close()
          else stream.enqueue(chunk.value)
        },
        cancel: (reason) => reader.cancel(reason),
      })
      return new Response(body, { status: response.status, headers: response.headers })
    } finally {
      clearTimeout(timer)
    }
  }

  async function openTicket(token: string, ticket: Ticket, init: RequestInit, isGet: boolean) {
    const live = () => tickets.get(token) === ticket && ticket.until > now() && !init.signal?.aborted
    const log = (label: string, bad = false) => history.record(ticket.trace, label, undefined, bad)
    while (ticket.opening) await ticket.opening
    if (!live()) throw new Error('请求已取消')
    const query = ticket.fallback
    if (!query || ticket.fetched) return openAudio(ticket.media, init)
    // Serialize the initial probes. Never splice different encodings into a
    // ticket once a GET has started, or issue a second playback command.
    let unlock!: () => void
    ticket.opening = new Promise<void>((done) => { unlock = done })
    try {
      try {
        const response = await openAudio(ticket.media, init)
        if (isGet && response.ok) ticket.fallback = undefined
        return response
      } catch (err) {
        if (!live() || !ticket.media.valid() || !enabled(ticket.device)) throw err
      }
      ticket.fallback = undefined
      log('Navidrome 取流失败，转查网络曲库', true)
      const signal = AbortSignal.any([init.signal ?? new AbortController().signal, AbortSignal.timeout(12000)])
      const tracks = await networkFallback(query, search, signal).catch(() => {
        log('网络曲库搜索失败或超时', true)
        throw new Error('网络搜索失败')
      })
      if (!tracks.length) log('网络曲库未找到匹配歌曲', true)
      for (const track of tracks.slice(0, 3)) {
        if (!live() || signal.aborted || !enabled(ticket.device)) break
        if (track.kind !== 'net') continue
        log(`网络曲库匹配 · ${track.platform} · ${track.song.name} · ${track.song.singer}`)
        try {
          const media = await resolve(track, log)
          if (!live() || signal.aborted || !media.valid()) break
          const response = await openAudio(media, init)
          if (response.status === 416) return response
          if (!live() || !enabled(ticket.device)) {
            await response.body?.cancel()
            break
          }
          history.matched(ticket.trace, track.platform, track.song.name, track.song.singer || '')
          ticket.media = media
          ticket.source = track.platform
          return response
        } catch {
          log(`${track.platform} 取流失败`, true)
        }
      }
      throw new Error('无可用音频')
    } finally {
      ticket.opening = undefined
      unlock()
    }
  }

  app.get<{ Params: { ticket: string } }>(
    '/speaker-media/:ticket.mp3',
    { logLevel: 'silent' },
    async (req, reply) => {
      const ticket = tickets.get(req.params.ticket)
      reply.header('Cache-Control', 'private, no-store').header('X-Content-Type-Options', 'nosniff')
      if (!ticket || ticket.until <= now() || !ticket.media.valid()) return reply.code(404).send()
      return proxyMediaStream(req, reply, ticket.media.url, ticket.media.suffix, async (_, init) => {
        const trace = ticket.trace
        history.record(trace, `收到 ${req.method}${req.headers.range ? ' 分段' : ''} 请求`)
        const response = await openTicket(req.params.ticket, ticket, init ?? {}, req.method === 'GET').catch(() => {
          if (tickets.has(req.params.ticket) && !init?.signal?.aborted) history.record(trace, '上游音频读取失败', '取流失败', true)
          throw new Error('音频取流失败')
        })
        if (tickets.get(req.params.ticket) !== ticket) {
          await response.body?.cancel()
          throw new Error('推流已取消')
        }
        if (req.method === 'GET' && response.ok && response.body) {
          if (!ticket.fetched)
            try {
              history.fetched(trace, ticket.source)
            } catch {
              app.log.warn('音箱取流标记写入失败')
            }
          history.record(trace, `开始转发音频 · ${ticket.source} · HTTP ${response.status}`, ticket.fetched ? undefined : '已取流')
          if (!ticket.fetched && ticket.attempts >= 3 && state.session) observe(req.params.ticket, state.session)
          ticket.fetched = true
          reply.raw.once('close', () => {
            if (tickets.get(req.params.ticket) === ticket)
              history.record(trace, reply.raw.writableFinished ? '本次音频响应已发送' : '客户端中断本次取流')
          })
        } else history.record(trace, `上游响应 · HTTP ${response.status}`, undefined, !response.ok)
        return response
      })
    },
  )

  await app.register(async (panel) => {
    panel.addHook('onRequest', async (req, reply) => {
      reply.header('Cache-Control', 'no-store')
      if (!hasWebSession(req) && !(isKeyCall(req) && speakerEnabled() && clientRoutes.has(`${req.method} ${req.routeOptions.url}`)))
        return reply.code(403).send({ code: 'speaker_not_authorized', error: '请使用网页登录或为 APPKEY 授予小爱音箱权限' })
      if (req.method === 'POST' && req.headers['x-musichub-speaker'] !== '1')
        return reply.code(403).send({ error: '需要网页操作' })
    })
    panel.get(api, async () => ({
      linked: !!state.session,
      base: state.base,
      ...(state.session?.reauth ? { reauthRequired: true } : {}),
    }))
    panel.get<{ Querystring: Filter }>(api + '/history', async (req, reply) => {
      if (!state.session) return { rows: [], devices: [], page: 1, total: 0, unlinked: true }
      if (Object.values(req.query).some((x) => typeof x !== 'string'))
        return reply.code(400).send({ error: '查询参数无效' })
      return history.list(state.session.uid, req.query)
    })
    panel.get<{ Params: { id: string } }>(api + '/history/:id', async (req, reply) => {
      const item = state.session && history.detail(state.session.uid, req.params.id)
      return item || reply.code(404).send({ error: '记录不存在或账号已切换' })
    })
    panel.post(api + '/history/clear', async () => {
      if (state.session) history.clear(state.session.uid)
      return { ok: true }
    })
    panel.post<{ Body: { device: string; before?: number } }>(
      api + '/conversations',
      { bodyLimit: 1024 },
      async (req, reply) => {
        const session = state.session,
          speaker = speakers.find((d) => d.id === req.body?.device)
        if (!session || !speaker || !mina.conversations)
          return reply.code(409).send({ error: '请连接小米账号并刷新设备' })
        const before = req.body.before ?? now()
        if (!Number.isSafeInteger(before) || before <= 0 || before > now())
          return reply.code(400).send({ error: '无效的对话时间' })
        const result = await withAuth(session, (s) => mina.conversations!(s, speaker, before))
        if (session !== state.session) throw new SpeakerError('账号已变更，请重新选择音箱')
        return {
          ...result,
          rows: result.rows.map((row) => {
            const link = history.association(session.uid, speaker.id, row)
            const music = !!link || isMusic(row.query)
            return {
              ...row,
              music,
              origin: link?.fetched ? 'hub' : music && row.audio ? 'xiaomi' : 'unknown',
              trace: link?.trace,
              result: link?.result,
            }
          }),
        }
      },
    )
    panel.post(api + '/voice/import', async (_req, reply) =>
      reply.code(410).send({ error: '请刷新页面，改用「对话记录」查看米家问答' }),
    )
    panel.post<{ Body: { base: string } }>(api + '/address', async (req, reply) => {
      const base = baseUrl(req.body?.base)
      if (!base) return reply.code(400).send({ error: '请填写音箱可访问的 MusicHub 地址，不能使用本机回环地址' })
      save({ ...state, base })
      return { base }
    })
    panel.post(api + '/qr', async () => {
      const qr = await mina.start()
      pairing = { ...qr, id: key() }
      return { id: pairing.id, image: qr.image, expires: qr.expires }
    })
    panel.post<{ Body: { id: string } }>(api + '/poll', async (req, reply) => {
      const qr = pairing
      if (!qr || qr.id !== req.body?.id || qr.expires <= now())
        return reply.code(410).send({ error: '二维码已过期，请重新扫码' })
      const session = await mina.poll(qr)
      if (qr !== pairing || qr.expires <= now()) return reply.code(410).send({ error: '二维码已失效' })
      if (!session) return { linked: false }
      save({ base: state.base, session })
      speakers = []
      pairing = undefined
      return { linked: true }
    })
    panel.post(api + '/unlink', async () => {
      pairing = undefined
      save({ base: state.base })
      speakers = []
      return { linked: false }
    })
    panel.get(api + '/devices', async () => {
      const session = state.session
      if (!session) return { devices: [] }
      if (!session.miot && session.refreshToken && mina.refresh && !session.reauth) {
        try {
          await refreshSession(session)
        } catch (err) {
          if (err instanceof SpeakerReauthError) throw err
        }
      }
      const devices = await withAuth(session, (s) => mina.devices(s))
      if (session !== state.session) throw new SpeakerError('账号已变更，请刷新设备')
      speakers = devices
      synchronize()
      return {
        devices: devices.map(({ id, name, hardware, presence, miotDid }) => ({
          id,
          takeover: preference(id),
          name,
          hardware,
          presence,
          textReady: !!session.miot && !!miotDid && supportsText(hardware),
          textIssue: !supportsText(hardware)
            ? '此型号暂不支持文字指令。'
            : !miotDid
              ? '未获取到米家设备编号，请刷新设备。'
              : !session.miot
                ? '请在下方重新扫码，授权米家文字指令。'
                : undefined,
        })),
      }
    })
    panel.post<{ Body: Preference }>(api + '/takeover', { bodyLimit: 1024 }, async (req, reply) => {
      const { device, enabled, priority } = req.body || {}
      if (
        !state.session ||
        !speakers.some((d) => d.id === device) ||
        typeof enabled !== 'boolean' ||
        !['local', 'network'].includes(priority)
      )
        return reply.code(400).send({ error: '请确认设备和曲库优先级' })
      if (enabled && !state.base) return reply.code(409).send({ error: '请先保存音箱取歌地址' })
      const takeover = (state.takeover || []).filter((p) => p.device !== device)
      takeover.push({ device, enabled, priority })
      save({ ...state, takeover }, true)
      engine.stop(device)
      running.delete(device)
      for (const ticket of tickets.values()) if (ticket.device === device) ticket.queue = false
      synchronize()
      return preference(device)
    })
    type Action = {
      device: string
      action: string
      volume?: number
      navId?: string
      ref?: string
      mode?: string
      searchAt?: number
      text?: string
    }
    panel.post<{ Body: Action }>(api + '/control', { bodyLimit: 2048 }, async (req, reply) => {
      const { device, action, volume, navId, ref, mode = 'auto' } = req.body || {}
      const speaker = speakers.find((d) => d.id === device)
      const current = state
      const session = current.session
      if (!session || !speaker) return reply.code(409).send({ error: '请连接小米账号并刷新设备' })
      expire()
      const ticket = [...tickets.values()].find((t) => t.device === device)
      if (action === 'status') {
        return {
          ...(await status(session, device, ticket)),
          fetched: ticket?.fetched ?? null,
          pushedTitle: ticket?.fetched && !ticket.ended ? ticket.pushedTitle : undefined,
          takeover: preference(device),
        }
      }
      if (active.has(device)) return reply.code(409).send({ error: '音箱正在处理上一条指令' })
      if (['push', 'stop'].includes(action)) engine.reset(device)
      active.add(device)
      let trace: string | undefined
      try {
        if (action === 'text') {
          const text = typeof req.body.text === 'string' ? req.body.text.trim() : ''
          if (!text || text.length > 100 || /[\u0000-\u001f\u007f]/.test(text))
            return reply.code(400).send({ error: '请输入 1 至 100 字的单行指令' })
          if (!mina.execute) throw new SpeakerError('请重新扫码授权米家文字指令')
          if (!session.miot && session.refreshToken && mina.refresh && !session.reauth)
            await refreshSession(session)
          if (!session.miot)
            throw new SpeakerError(session.refreshToken ? '米家授权暂不可用，请稍后重试' : '请重新扫码授权米家文字指令')
          await withAuth(session, (s) => mina.execute!(s, speaker, text))
          return { ok: true }
        }
        if (['play', 'pause', 'stop'].includes(action)) {
          const result = await withAuth(session, (s) =>
            mina.command(s, device, {
              method: 'player_play_operation',
              message: { action, media: 'app_ios' },
            }),
          )
          if (ticket)
            history.record(ticket.trace, `下发控制 · ${{ play: '继续', pause: '暂停', stop: '停止' }[action]}`)
          if (action === 'stop') revoke(device)
          return result
        }
        if (
          action === 'volume' &&
          typeof volume === 'number' &&
          Number.isInteger(volume) &&
          volume >= 0 &&
          volume <= 100
        ) {
          const result = await withAuth(session, (s) =>
            mina.command(s, device, {
              method: 'player_set_volume',
              message: { volume, media: 'app_ios' },
            }),
          )
          if (ticket) history.record(ticket.trace, `下发音量 · ${volume}%`)
          return result
        }
        if (
          action !== 'push' ||
          !['auto', 'music', 'music_type', 'url'].includes(mode) ||
          (navId !== undefined) === (ref !== undefined)
        )
          return reply.code(400).send({ error: '无效的音箱指令' })
        const track: Track | undefined =
          typeof navId === 'string' && navId ? { kind: 'nav', id: navId } : tracks.get(ref!)?.value
        const local = track?.kind === 'nav' ? library.peekSong(track.id) : undefined
        const net = track?.kind === 'net' ? track.song : undefined
        trace = history.begin(
          session.uid,
          speaker,
          track?.kind === 'net' ? track.platform : track ? 'Navidrome' : '网络曲库',
          local?.title || net?.name || '未识别歌曲',
          local?.artist || net?.singer || '',
          req.body.searchAt,
        )
        if (!track || !current.base)
          history.record(trace, !track ? '歌曲引用已过期' : '未设置取歌地址', '推送失败', true)
        if (!track) return reply.code(410).send({ error: '歌曲已过期，请重新搜索' })
        if (!current.base) return reply.code(409).send({ error: '请先设置音箱取歌地址' })
        if (net) history.record(trace, '匹配网络搜索结果')
        const media = await resolve(track, (label, bad) => history.record(trace!, label, undefined, bad))
        if (current !== state || !media.valid()) throw new SpeakerError('配置已变更，请重新推送')
        const pushedTitle = [local?.title || net?.name, local?.artist || net?.singer].filter(Boolean).join(' · ')
        return await dispatch(session, speaker, trace, media, pushedTitle, track.kind === 'net' ? track.platform : 'Navidrome', mode)
      } catch (err) {
        if (trace)
          history.record(trace, err instanceof SpeakerError ? err.message : '音源或设备服务异常', '推送失败', true)
        else if (ticket) history.record(ticket.trace, '设备控制失败', undefined, true)
        throw err
      } finally {
        active.delete(device)
      }
    })
  })
}
