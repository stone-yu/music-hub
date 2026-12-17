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
export type Filter = { device?: string; q?: string; from?: string; to?: string; page?: string; kind?: string }

export function speakerHistory(now: () => number) {
  const db = initDb()
  db.exec(`CREATE TABLE IF NOT EXISTS speaker_history (
    id TEXT PRIMARY KEY, owner TEXT NOT NULL, device TEXT NOT NULL, speaker TEXT NOT NULL,
    started INTEGER NOT NULL, kind TEXT NOT NULL, source TEXT NOT NULL, title TEXT NOT NULL, artist TEXT NOT NULL,
    result TEXT NOT NULL, events TEXT NOT NULL, position INTEGER, duration INTEGER);
    CREATE INDEX IF NOT EXISTS speaker_recent ON speaker_history(owner, started DESC)`)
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
  function begin(uid: string, speaker: Speaker, source: string, title: string, artist: string, searchAt?: number) {
    const id = randomUUID(),
      at = now(),
      steps: Item[] = []
    if (typeof searchAt === 'number' && Number.isSafeInteger(searchAt) && searchAt <= at && searchAt > at - 1800000)
      steps.push({ at: searchAt, label: '首页搜索（浏览器时间）', bad: false })
    steps.push({ at, label: '网页提交推送', bad: false })
    write.run(
      id,
      digest(uid),
      digest(uid, speaker.id),
      clean(speaker.name),
      at,
      'web',
      source,
      clean(title) || '未知歌曲',
      clean(artist),
      '准备中',
      JSON.stringify(steps),
    )
    return id
  }
  function voice(uid: string, speaker: Speaker, records: { time: number; title: string }[]) {
    let added = 0
    for (const { time, title } of records) {
      if (!Number.isSafeInteger(time) || time < now() - 90 * day || time > now() + 60000) continue
      const id = digest(uid, speaker.id, time, title)
      added += write.run(
        id,
        digest(uid),
        digest(uid, speaker.id),
        clean(speaker.name),
        time,
        'voice',
        '小米语音',
        clean(title),
        '',
        '点歌请求',
        JSON.stringify([
          { at: time, label: '音箱识别点歌请求', bad: false },
          { at: now(), label: '手动导入 · 无 MusicHub 推流证据', bad: false },
        ]),
      ).changes
    }
    return added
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
    const where = `WHERE owner=?1 AND (?2='' OR device=?2) AND (?3='' OR kind=?3)
      AND (instr(lower(title||' '||artist),lower(?4))>0 OR id=?4) AND started>=?5 AND started<?6`
    const args = Object.fromEntries(params.map((v, i) => [i + 1, v]))
    const total = db.prepare(`SELECT count(*) FROM speaker_history ${where}`).pluck().get(args) as number
    const page = Math.min(Math.max(1, parseInt(f.page || '1') || 1), Math.max(1, Math.ceil(total / 20)))
    const rows = db
      .prepare(
        `SELECT id,speaker,started,kind,source,title,artist,result,position,duration FROM speaker_history ${where} ORDER BY started DESC,rowid DESC LIMIT 20 OFFSET ${20 * (page - 1)}`,
      )
      .all(args)
    const devices = db
      .prepare(
        'SELECT device, speaker, max(started) AS latest FROM speaker_history WHERE owner=? GROUP BY device ORDER BY latest DESC',
      )
      .all(owner)
    return { rows, devices, total, page }
  }
  function detail(uid: string, id: string) {
    const item = db
      .prepare(
        'SELECT id,speaker,started,kind,source,title,artist,result,position,duration,events FROM speaker_history WHERE owner=? AND id=?',
      )
      .get(digest(uid), id) as EventList | undefined
    if (item) return { ...item, events: JSON.parse(item.events) }
  }
  return {
    begin,
    voice,
    record,
    list,
    detail,
    prune,
    clear: (uid: string) => db.prepare('DELETE FROM speaker_history WHERE owner=?').run(digest(uid)),
  }
}
