import { library } from '../library/cache.js'
import { searchService } from '../search/index.js'
import type { Track } from './media.js'

type Source = Track['kind']
type Row = { time: number; query: string; audio?: boolean }
type Song = { id: string; title: string; artist: string; suffix?: string }
export type TakeoverContext = {
  query: string
  time: number
  trigger: 'voice' | 'auto' | 'text'
  signal: AbortSignal
}
export interface TakeoverOptions {
  poll: (device: string, signal: AbortSignal) => Promise<Row[]>
  // false = no playable link; throw = potentially delivered, never retry that command.
  play: (device: string, track: Track, ctx: TakeoverContext) => Promise<boolean>
  started?: (device: string, ctx: TakeoverContext) => void
  step?: (ctx: TakeoverContext, label: string, bad?: boolean) => void
  miss?: (device: string, ctx: TakeoverContext) => void
  songs?: () => readonly Song[]
  search?: typeof searchService.searchAggregate
  intervalMs?: number
  pollTimeoutMs?: number
  timeoutMs?: number
  now?: () => number
}

type Request = { kind: 'song' | 'artist' | 'random'; keyword: string; artist?: string }
type Intent = Request | 'stop' | 'prev' | 'next'
const normalize = (s: string) =>
  s
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\p{P}]/gu, '')
function parse(query: string): Intent | undefined {
  if (typeof query !== 'string' || query.length > 100 || /[\r\n]/.test(query)) return
  const q = query
    .trim()
    .replace(/^小爱同学[，, ]*/, '')
    .replace(/^(?:麻烦|请)?(?:你)?(?:帮我|给我)?\s*/, '')
    .replace(/[。！!，,]+$/, '')
    .trim()
  if (/^(?:停止|关闭|结束|别放了|不要放了|不听了|停下|停|停一下)(?:播放)?(?:歌曲|音乐)?$/.test(q)) return 'stop'
  if (/^(?:播放|切到|切换到|换|来)?(?:下|换|再来)一首(?:歌|歌曲)?$/.test(q)) return 'next'
  if (/^(?:播放|切到|切换到|换|来)?上一首(?:歌|歌曲)?$/.test(q)) return 'prev'
  if (
    /^(?:随机播放|随便放|随便播放|随机放|放点|来点|播放一些|放些)(?:一首|几首)?(?:歌|音乐|歌曲)$/.test(q) ||
    q === '随机播放' ||
    /^(?:播放|放|我想听)(?:音乐|歌曲|一首歌)$/.test(q)
  )
    return { kind: 'random', keyword: '热门歌曲' }
  const match = q.match(
    /^(?:随机播放|播放|放一首|来一首|点歌|我想听|想听|听一首|放首|放一下)(?:一首|一曲|歌曲|音乐)?\s*(.+)$/u,
  )
  if (!match) return
  const raw = match[1].trim()
  if (
    !raw ||
    raw.length > 60 ||
    /[？?；;:：@／/]|\d{7}|然后|并且|顺便|接着|再帮我|打开|关闭|设置|提醒|定时|音量|闹钟|视频|电影|电视|频道|新闻|天气|预报|广播|电台|故事|笑话|相声|评书|小说|播客|有声书|录音|留言|电话|摄像|监控|空调|窗帘|扫地机|灯光|第.+[集章]|[上下]一集|快进|暂停|继续播放|^(?:本地|蓝牙|这个|那个|一下|一首|一曲|歌曲|歌|下一首|上一首)$|[吗呢吧]$/u.test(
      raw,
    )
  )
    return
  const keyword = raw.replace(/[《》「」“”]/gu, '').trim()
  if (!normalize(keyword)) return
  // Only split explicit artist syntax. A bare 的 may belong to a title (我的歌声里).
  const named = raw.match(/^(.{1,24}?)(?:唱的(?!歌$)|的(?=\s*[《「“]))\s*(.+)$/u)
  if (named) {
    const title = named[2].replace(/[《》「」“”]/gu, '').trim()
    if (!normalize(title) || !normalize(named[1])) return
    return { kind: 'song', artist: named[1].trim(), keyword: title }
  }
  const singer = keyword.match(/^(.{1,24}?)(?:的歌|的歌曲|的音乐|唱的歌)$/u)
  if (singer) return { kind: 'artist', keyword: singer[1] }
  return { kind: 'song', keyword }
}
export function isMusic(query: string) {
  const intent = parse(query)
  return !!intent && intent !== 'stop'
}

// Rotate only after filtering: unrelated search hits must not cost a platform its turn.
function networkChoices(matches: Track[]) {
  const buckets = new Map(['wy', 'tx', 'kg', 'kw', 'mg'].map((id) => [id, new Map<string, Track>()] as const))
  for (const track of matches) {
    if (track.kind !== 'net') continue
    const bucket = buckets.get(track.platform)
    const id = normalize(track.song.name) + '\0' + normalize(track.song.singer || '')
    if (bucket && !bucket.has(id)) bucket.set(id, track)
  }
  const iterators = Array.from(buckets.values(), (bucket) => bucket.values())
  const picks: Track[] = []
  while (picks.length < 6) {
    const before = picks.length
    for (const it of iterators) {
      const next = it.next()
      if (!next.done) picks.push(next.value)
      if (picks.length === 6) break
    }
    if (picks.length === before) break
  }
  return picks
}

// Each group is a single logical song. Alternative providers aren't queue entries.
function candidates(request: Request, source: Source, songs: readonly Song[], online: Track[]) {
  const wanted = normalize(request.keyword)
  const singer = request.artist && normalize(request.artist)
  const groups = new Map<string, Track[]>()
  const exact: Track[] = [],
    versions: Track[] = []
  function add(title: string, artist: string, track: Track) {
    if (!title) return
    const song = normalize(title),
      who = normalize(artist || '')
    const artists = [who, ...(artist || '').split(/[、,，&/]/).map(normalize)].filter(Boolean)
    if (request.kind === 'song') {
      if (singer && !artists.includes(singer)) return
      const hit = (name: string) =>
        wanted === name ||
        (!singer && artists.some((a) => wanted === a + '的' + name || wanted === a + name || wanted === name + a))
      if (hit(song)) exact.push(track)
      else {
        const base = title.replace(
          /(?:[(（【\[][^)）】\]]+[)）】\]]|(?:现场|伴奏|翻唱|演唱会|纯音乐|(?<![a-z])(?:live|cover|remix|instrumental))(?:版)?)\s*$/iu,
          '',
        )
        if (base !== title) {
          const plain = normalize(base)
          if (plain && hit(plain)) versions.push(track)
        }
      }
      return
    }
    if (request.kind === 'artist' && !artists.includes(wanted)) return
    const id = song + '\0' + who
    if (!groups.has(id)) groups.set(id, [])
    const group = groups.get(id)!
    if (group.length < 5) group.push(track)
  }
  if (source === 'nav') {
    for (const s of songs)
      if (!/^(mp4|mov|mkv|webm|m4v|avi)$/i.test(s.suffix || '')) add(s.title, s.artist, { kind: 'nav', id: s.id })
  } else for (const track of online) if (track.kind === 'net') add(track.song.name, track.song.singer, track)
  if (request.kind === 'song') {
    const choose = (tracks: Track[]) => source === 'net' ? networkChoices(tracks) : tracks.slice(0, 6)
    return { queue: exact.length ? [choose(exact)] : [], versions: choose(versions) }
  }
  const queue = [...groups.values()]
  if (request.kind === 'random')
    for (let i = queue.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1))
      ;[queue[i], queue[j]] = [queue[j], queue[i]]
    }
  return { queue: queue.slice(0, 50), versions: [] }
}

type Search = NonNullable<TakeoverOptions['search']>
async function networkCandidates(request: Request, search: Search, signal: AbortSignal) {
  signal.throwIfAborted()
  const keyword = request.artist ? `${request.artist} ${request.keyword}` : request.keyword
  const result = await until(search(keyword, 1, undefined, 20), AbortSignal.any([signal, AbortSignal.timeout(8000)]))
  signal.throwIfAborted()
  if (result.results.length && !result.results.some((r) => r.ok)) throw new Error('网络曲库搜索失败')
  const online: Track[] = []
  for (const { ok, platform, list } of result.results)
    if (ok) for (const song of list) online.push({ kind: 'net', platform, song })
  return candidates(request, 'net', [], online)
}

export async function networkFallback(query: string, search: Search, signal: AbortSignal): Promise<Track[]> {
  const intent = parse(query)
  if (!intent || typeof intent === 'string' || intent.kind !== 'song') return []
  const { queue, versions } = await networkCandidates(intent, search, signal)
  return [...(queue[0] ?? []), ...versions].slice(0, 6)
}

// Some provider adapters cannot abort network I/O. Always stop awaiting them on
// cancellation and never continue to a side effect using a late result.
function until<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason)
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
    operation.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}
class Session {
  readonly lifetime = new AbortController()
  timer?: NodeJS.Timeout
  task?: AbortController
  failures = 0
  ready = false
  lastPoll = 0
  queue: Track[][] = []
  index = -1
  constructor(
    readonly priority: Source,
    public watermark: number,
  ) {}
  reset() {
    this.task?.abort()
    this.task = undefined
    this.queue = []
    this.index = -1
  }
}

export class Takeover {
  private readonly sessions = new Map<string, Session>()
  private readonly now: () => number
  constructor(private readonly options: TakeoverOptions) {
    this.now = options.now ?? Date.now
  }
  state(device: string) {
    const s = this.sessions.get(device)
    return {
      running: !!s,
      ready: s?.ready ?? false,
      failures: s?.failures ?? 0,
      lastPoll: s?.lastPoll ?? 0,
      queueSize: s?.queue.length ?? 0,
      index: s?.index ?? -1,
    }
  }
  start(device: string, priority: Source = 'nav') {
    if (this.sessions.get(device)?.priority === priority) return
    this.stop(device)
    const s = new Session(priority, this.now())
    this.sessions.set(device, s)
    void this.poll(device, s)
  }
  reset(device: string) {
    const s = this.sessions.get(device)
    if (s) {
      s.reset()
      s.watermark = Math.max(s.watermark, this.now())
    }
  }
  stop(device: string) {
    const s = this.sessions.get(device)
    if (!s) return
    this.sessions.delete(device)
    clearTimeout(s.timer)
    s.lifetime.abort()
    s.reset()
  }
  close() {
    for (const device of this.sessions.keys()) this.stop(device)
  }

  private async poll(device: string, s: Session) {
    const deadline = new AbortController()
    const timer = setTimeout(() => deadline.abort(), this.options.pollTimeoutMs ?? 10000).unref()
    const signal = AbortSignal.any([s.lifetime.signal, deadline.signal])
    try {
      const rows = await until(this.options.poll(device, signal), signal)
      signal.throwIfAborted()
      const now = this.now()
      let newest: Row | undefined
      for (const r of rows) {
        if (!Number.isSafeInteger(r.time) || r.time <= s.watermark || r.time > now + 5000) continue
        // A subsequent unrelated question must not obscure a stop in the same batch.
        if (s.ready && parse(r.query) === 'stop') s.reset()
        if (!newest || r.time > newest.time) newest = r
      }
      const baseline = !s.ready
      s.ready = true
      s.lastPoll = now
      s.failures = 0
      if (baseline) s.watermark = Math.max(now, s.watermark)
      if (newest) {
        s.watermark = Math.max(s.watermark, newest.time)
        if (!baseline && now - newest.time <= 15000) {
          const intent = parse(newest.query)
          if (intent && intent !== 'stop') void this.run(device, s, intent, newest.query, newest.time, 'voice')
          else if (newest.audio) s.reset()
        }
      }
    } catch {
      s.failures++
    } finally {
      clearTimeout(timer)
      if (!s.lifetime.signal.aborted) {
        const delay = Math.min(60000, (this.options.intervalMs ?? 2500) * 2 ** Math.min(6, s.failures))
        s.timer = setTimeout(() => void this.poll(device, s), delay).unref()
      }
    }
  }
  async command(device: string, query: string, trigger: 'voice' | 'text' = 'text') {
    const s = this.sessions.get(device),
      intent = parse(query)
    if (!s || !intent) return false
    if (intent === 'stop') {
      this.reset(device)
      return false
    }
    return this.run(device, s, intent, query, this.now(), trigger)
  }
  async advance(device: string) {
    const s = this.sessions.get(device)
    if (!s || s.task || s.index < 0 || s.index + 1 >= s.queue.length) return false
    return this.run(device, s, 'next', '下一首', this.now(), 'auto')
  }
  private async run(
    device: string,
    s: Session,
    intent: Exclude<Intent, 'stop'>,
    query: string,
    time: number,
    trigger: TakeoverContext['trigger'],
  ) {
    const step = intent === 'prev' ? -1 : 1
    if (typeof intent === 'string' && (s.index < 0 || !s.queue[s.index + step])) return false
    if (typeof intent === 'object') s.reset()
    else s.task?.abort()
    const task = (s.task = new AbortController())
    const timeout = setTimeout(() => task.abort(), this.options.timeoutMs ?? 25000).unref()
    const ctx = { query, time, trigger, signal: task.signal }
    let succeeded = false
    const tryQueue = async (queue: Track[][], start: number) => {
      for (let i = start, tries = 0; queue[i] && tries < 6; i += step) {
        for (const track of queue[i]) {
          if (++tries > 6) return false
          task.signal.throwIfAborted()
          const ok = await until(this.options.play(device, track, ctx), task.signal)
          task.signal.throwIfAborted()
          if (ok) {
            s.queue = queue
            s.index = i
            return true
          }
        }
      }
      return false
    }
    try {
      this.options.started?.(device, ctx)
      if (typeof intent === 'string') {
        succeeded = await tryQueue(s.queue, s.index + step)
        return succeeded
      }
      const order: Source[] = s.priority === 'nav' ? ['nav', 'net'] : ['net', 'nav']
      const deferred: Track[][] = []
      const report = (label: string, bad = false) => {
        if (task.signal.aborted) return
        try {
          this.options.step?.(ctx, label, bad)
        } catch {
          /* tracing must not interrupt playback */
        }
      }
      for (const source of order) {
        task.signal.throwIfAborted()
        const label = source === 'nav' ? '个人曲库' : '网络曲库'
        let matches: ReturnType<typeof candidates>
        try {
          matches = source === 'nav'
            ? candidates(intent, source, (this.options.songs ?? library.getSongs)(), [])
            : await networkCandidates(intent, this.options.search ?? searchService.searchAggregate, task.signal)
        } catch {
          report(`${label}搜索失败`, true)
          continue
        }
        const { queue, versions } = matches
        if (versions.length) deferred.push(versions)
        report(`${label}搜索 · ${queue.length ? '匹配成功' : versions.length ? '仅有其他版本，稍后尝试' : '未匹配'}`)
        if (queue.length && await tryQueue(queue, 0)) {
          succeeded = true
          return true
        }
      }
      // Versions are alternate streams of a single song, never additional queue entries.
      for (const versions of deferred) {
        report('尝试其他版本')
        if (await tryQueue([versions], 0)) {
          succeeded = true
          return true
        }
      }
      return false
    } catch {
      return false
    } finally {
      clearTimeout(timeout)
      if (s.task === task) {
        s.task = undefined
        if (!succeeded && !task.signal.aborted) {
          try {
            this.options.miss?.(device, ctx)
          } catch {
            /* observability must not break polling */
          }
        }
      }
    }
  }
}
