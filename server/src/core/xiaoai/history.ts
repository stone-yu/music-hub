import { createHash, randomUUID } from 'node:crypto'
import { initDb } from '../db/index.js'
import type { Speaker } from './mina.js'

const day = 86400000
const digest = (...parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')
const clean = (s: string) =>
  String(s || '')
    .replace(/(?:https?:\/\/|(?:serviceToken|passToken|token)=)\S+/gi, '[已隐藏]')
    .slice(0, 160)
type Item = { at: number; label: string; bad: boolean }
type EventList = { events: string; result: string }
type HistoryRow = {
  id: string
  speaker: string
  started: number
  kind: string
  source: string
  fetched: number
  title: string
  artist: string
  result: string
  position: number | null
  duration: number | null
}
const fields = 'id,speaker,started,kind,source,fetched,title,artist,result,position,duration'
const notFetched = new Set(['未收到取流', '未接管', '取流失败', '推送失败', '已取消'])
export type Filter = { device?: string; q?: string; from?: string; to?: string; page?: string; kind?: string }
type Utterance = { time: number; query: string }
// Never infer a link from a similar title or a nearby timestamp alone.
const dialogueId = (uid: string, device: string, row: Utterance) =>
  digest('dialogue-v1', uid, device, row.time, row.query.trim())

export function speakerHistory(now: () => number) {
  const db = initDb()
  db.exec(`CREATE TABLE IF NOT EXISTS speaker_history (
    id TEXT PRIMARY KEY, owner TEXT NOT NULL, device TEXT NOT NULL, speaker TEXT NOT NULL,
    started INTEGER NOT NULL, kind TEXT NOT NULL, source TEXT NOT NULL, title TEXT NOT NULL, artist TEXT NOT NULL,
    result TEXT NOT NULL, events TEXT NOT NULL, position INTEGER, duration INTEGER);
    CREATE INDEX IF NOT EXISTS speaker_recent ON speaker_history(owner, started DESC)`)
  if (!db.prepare("SELECT 1 FROM pragma_table_info('speaker_history') WHERE name='fetched'").get())
    db.exec('ALTER TABLE speaker_history ADD COLUMN fetched INTEGER NOT NULL DEFAULT 0')
  const receipt = db.prepare('UPDATE speaker_history SET fetched=1,source=coalesce(?,source) WHERE id=?')
  const linked = db.prepare(
    "SELECT id AS trace,result,fetched FROM speaker_history WHERE id=? AND owner=? AND kind='takeover'",
  )
  const match = db.prepare(
    'UPDATE speaker_history SET source=CASE WHEN fetched=1 THEN source ELSE ? END,title=?,artist=? WHERE id=?',
  )
  const write = db.prepare(`INSERT OR IGNORE INTO speaker_history
    (id,owner,device,speaker,started,kind,source,title,artist,result,events) VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
  const read = db.prepare('SELECT events,result FROM speaker_history WHERE id=?')
  const update = db.prepare(
    `UPDATE speaker_history SET events=?,result=?,position=coalesce(?,position),duration=coalesce(?,duration) WHERE id=?`,
  )
  function prune() {
    db.prepare('DELETE FROM speaker_history WHERE started < ?').run(now() - 90 * day)
  }
  prune()
  function begin(
    uid: string,
    speaker: Speaker,
    source: string,
    title: string,
    artist: string,
    searchAt?: number,
    trigger?: Utterance | 'auto',
  ) {
    const id = trigger && trigger !== 'auto' ? dialogueId(uid, speaker.id, trigger) : randomUUID(),
      at = now(),
      steps: Item[] = []
    if (typeof searchAt === 'number' && Number.isSafeInteger(searchAt) && searchAt <= at && searchAt > at - 1800000)
      steps.push({ at: searchAt, label: '首页搜索（浏览器时间）', bad: false })
    steps.push({
      at,
      label: trigger === 'auto' ? '队列自动续播' : trigger ? '识别到语音点歌或切歌指令' : '网页提交推送',
      bad: false,
    })
    const added = write.run(
      id,
      digest(uid),
      digest(uid, speaker.id),
      clean(speaker.name),
      at,
      trigger ? 'takeover' : 'web',
      source,
      clean(title) || '未知歌曲',
      clean(artist),
      '准备中',
      JSON.stringify(steps),
    )
    if (!added.changes) throw new Error('重复的点歌请求')
    return id
  }
  function association(uid: string, device: string, row: Utterance) {
    return linked.get(dialogueId(uid, device, row), digest(uid)) as
      | { trace: string; result: string; fetched: number }
      | undefined
  }
  function record(id: string, label: string, result?: string, bad = false, position?: number, duration?: number) {
    const row = read.get(id) as EventList | undefined
    if (!row) return
    const events: Item[] = JSON.parse(row.events)
    const last = events.at(-1)
    if (last?.label !== label || last.bad !== bad) events.push({ at: now(), label: clean(label), bad })
    if (events.length > 120) events.splice(20, events.length - 120)
    update.run(JSON.stringify(events), result || row.result, position ?? null, duration ?? null, id)
  }
  function present(row: HistoryRow) {
    // A candidate, a cloud acknowledgement and even an old device status are not audio receipts.
    const fetched = row.fetched === 1
    let source = '来源未确认'
    if (fetched) source = row.source || source
    else if (notFetched.has(row.result)) source = '未取流'
    else if ((row.result === '准备中' || row.result === '等待取流') && now() - row.started < 3600000) source = '待确认'
    return { ...row, source, fetched }
  }
  function list(uid: string, f: Filter) {
    const owner = digest(uid)
    const params = [
      owner,
      f.device || '',
      f.kind || '',
      f.q?.trim().slice(0, 150) || '',
      Number(f.from) || 0,
      Number(f.to) || 8640000000000000,
    ]
    const where = `WHERE owner=?1 AND kind IN ('web','takeover') AND (?2='' OR device=?2) AND (?3='' OR kind=?3)
      AND (instr(lower(title||' '||artist),lower(?4))>0 OR id=?4) AND started>=?5 AND started<?6`
    const args = Object.fromEntries(params.map((v, i) => [i + 1, v]))
    const total = db.prepare(`SELECT count(*) FROM speaker_history ${where}`).pluck().get(args) as number
    const page = Math.min(Math.max(1, parseInt(f.page || '1') || 1), Math.max(1, Math.ceil(total / 20)))
    const rows = db
      .prepare(
        `SELECT ${fields} FROM speaker_history ${where} ORDER BY started DESC,rowid DESC LIMIT 20 OFFSET ${20 * (page - 1)}`,
      )
      .all(args) as HistoryRow[]
    const devices = db
      .prepare(
        "SELECT device, speaker, max(started) AS latest FROM speaker_history WHERE owner=? AND kind IN ('web','takeover') GROUP BY device ORDER BY latest DESC",
      )
      .all(owner)
    return { rows: rows.map(present), devices, total, page }
  }
  function detail(uid: string, id: string) {
    const item = db
      .prepare(
        `SELECT ${fields},events FROM speaker_history WHERE owner=? AND id=? AND kind IN ('web','takeover')`,
      )
      .get(digest(uid), id) as (HistoryRow & EventList) | undefined
    if (item) return { ...present(item), events: JSON.parse(item.events) }
  }
  return {
    begin,
    association,
    fetched: (id: string, source?: string) => receipt.run(clean(source?.trim() ?? '') || null, id),
    matched: (id: string, source: string, title: string, artist: string) =>
      match.run(clean(source), clean(title), clean(artist), id),
    record,
    list,
    detail,
    prune,
    clear: (uid: string) => db.prepare('DELETE FROM speaker_history WHERE owner=?').run(digest(uid)),
  }
}
