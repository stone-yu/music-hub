import type { FastifyInstance } from 'fastify'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { DATA_DIR, config } from '../core/config.js'
import { validateSession, parseCookie, SESSION_COOKIE } from '../core/auth/index.js'
import { proxyMediaStream } from '../core/media-stream.js'
import { searchService, ALL_PLATFORMS } from '../core/search/index.js'
import { Mina, playCommand, SpeakerError, type Pairing, type Session, type Speaker } from '../core/xiaoai/mina.js'
import { readMedia, resolveMedia, type Track, type Media } from '../core/xiaoai/media.js'
import { library } from '../core/library/cache.js'
import { speakerHistory, type Filter } from '../core/xiaoai/history.js'
import { supportsText } from '../core/xiaoai/miot.js'

const key = () => randomBytes(24).toString('hex')
const api = '/api/v1/xiaoai'
type State = { base: string; session?: Session }
type Options = {
  dir?: string
  mina?: Pick<Mina, 'start' | 'poll' | 'devices' | 'command'> &
    Partial<Pick<Mina, 'voice' | 'conversations' | 'execute'>>
  search?: typeof searchService.searchAggregate
  resolve?: typeof resolveMedia
  read?: typeof readMedia
  now?: () => number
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
    const res = await mina.command(session, device, { method: 'player_get_play_status', message: {} })
    if (session !== state.session) throw new SpeakerError('账号已变更，请刷新设备')
    if (ticket && !ticket.ended && [...tickets.values()].includes(ticket) && res.status !== undefined) {
      const label = ['已停止', '播放中', '已暂停', '空闲'][res.status] || '未知'
      if (ticket.fetched && res.status === 1) ticket.playing = true
      if (ticket.playing && (res.status === 0 || res.status === 3)) ticket.ended = true
      history.record(
        ticket.trace,
        `设备反馈 · ${label}`,
        ticket.fetched ? `设备${label}` : undefined,
        false,
        ticket.fetched && !ticket.ended ? res.position : undefined,
        ticket.fetched && res.duration ? res.duration : undefined,
      )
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
      t.playing ? 30000 : 10000,
    ).unref()
  }
  const active = new Set<string>()
  function save(next: State) {
    mkdirSync(dir, { recursive: true })
    const tmp = file + '.' + key()
    writeFileSync(tmp, JSON.stringify(next), { mode: 0o600, flag: 'wx' })
    renameSync(tmp, file)
    state = next
    for (const k of tickets.keys()) drop(k, '配置变更，链接失效')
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
    clearInterval(sweep)
    clearInterval(prune)
    for (const k of tickets.keys()) drop(k, '服务关闭')
  })
  function revoke(device: string, keep = '') {
    for (const [k, t] of tickets) if (t.device === device && k !== keep) drop(k, keep ? '已切歌' : '停止指令已送达')
  }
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
        const response = await read(ticket.media, init).catch(() => {
          history.record(trace, '上游音频读取失败', '取流失败', true)
          throw new Error('音频取流失败')
        })
        if (tickets.get(req.params.ticket) !== ticket) {
          await response.body?.cancel()
          throw new Error('推流已取消')
        }
        if (req.method === 'GET' && response.ok && response.body) {
          history.record(trace, `开始转发音频 · HTTP ${response.status}`, ticket.fetched ? undefined : '已取流')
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
      if (!config.auth.enabled || !validateSession(parseCookie(req.headers.cookie, SESSION_COOKIE)))
        return reply.code(403).send({ error: '请开启 MusicHub 登录鉴权并使用网页登录' })
      if (req.method === 'POST' && req.headers['x-musichub-speaker'] !== '1')
        return reply.code(403).send({ error: '需要网页操作' })
    })
    panel.get(api, async () => ({ linked: !!state.session, base: state.base }))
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
        const result = await mina.conversations(session, speaker, before)
        if (session !== state.session) throw new SpeakerError('账号已变更，请重新选择音箱')
        return result
      },
    )
    panel.post<{ Body: { device: string; confirm: boolean } }>(api + '/voice/import', async (req, reply) => {
      const session = state.session,
        speaker = speakers.find((d) => d.id === req.body?.device)
      if (!session || !speaker || req.body?.confirm !== true || !mina.voice)
        return reply.code(400).send({ error: '请先选择音箱并确认本次读取' })
      const records = await mina.voice(session, speaker)
      if (session !== state.session) throw new SpeakerError('账号已变更')
      return { added: history.voice(session.uid, speaker, records) }
    })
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
      const devices = await mina.devices(session)
      if (session !== state.session) throw new SpeakerError('账号已变更，请刷新设备')
      speakers = devices
      return {
        devices: devices.map(({ id, name, hardware, presence, miotDid }) => ({
          id,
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
        }
      }
      if (active.has(device)) return reply.code(409).send({ error: '音箱正在处理上一条指令' })
      active.add(device)
      let trace: string | undefined
      try {
        if (action === 'text') {
          const text = typeof req.body.text === 'string' ? req.body.text.trim() : ''
          if (!text || text.length > 100 || /[\u0000-\u001f\u007f]/.test(text))
            return reply.code(400).send({ error: '请输入 1 至 100 字的单行指令' })
          if (!mina.execute || !session.miot) throw new SpeakerError('请重新扫码授权米家文字指令')
          await mina.execute(session, speaker, text)
          return { ok: true }
        }
        if (['play', 'pause', 'stop'].includes(action)) {
          const result = await mina.command(session, device, {
            method: 'player_play_operation',
            message: { action, media: 'app_ios' },
          })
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
          const result = await mina.command(session, device, {
            method: 'player_set_volume',
            message: { volume, media: 'app_ios' },
          })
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
        const token = key()
        const command = playCommand(speaker.hardware, `${current.base}/speaker-media/${token}.mp3`, mode)
        history.record(trace, '生成单曲临时链接 · 1 小时')
        history.record(trace, `请求小米云 · ${command.method}`)
        const pushedTitle = [local?.title || net?.name, local?.artist || net?.singer].filter(Boolean).join(' · ')
        const next = { media, device, until: now() + 3600000, fetched: false, trace, attempts: 0, pushedTitle }
        tickets.set(token, next)
        try {
          await mina.command(session, device, command)
        } catch (err) {
          tickets.delete(token)
          throw err
        }
        if (current !== state || !tickets.has(token)) throw new SpeakerError('配置已变更，请重新推送')
        history.record(trace, '小米云接受指令', next.fetched ? undefined : '等待取流')
        revoke(device, token)
        observe(token, session)
        return { ok: true, trace }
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
