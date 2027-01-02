import { initDb } from './index.js'
import type { ScraperJobView, ScraperResult } from '../scrape/music-scraper.js'

let inited = false
function ensureTables(): void {
  if (inited) return
  const db = initDb()
  db.exec(`
    CREATE TABLE IF NOT EXISTS music_scrape_jobs (
      id TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      root TEXT NOT NULL,
      fields TEXT NOT NULL,
      total INTEGER NOT NULL DEFAULT 0,
      completed INTEGER NOT NULL DEFAULT 0,
      updated INTEGER NOT NULL DEFAULT 0,
      skipped INTEGER NOT NULL DEFAULT 0,
      failed INTEGER NOT NULL DEFAULT 0,
      results TEXT NOT NULL DEFAULT '[]',
      error TEXT,
      created_at INTEGER NOT NULL,
      finished_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_music_scrape_jobs_created ON music_scrape_jobs(created_at);
  `)
  inited = true
}

interface JobRow {
  id: string
  status: string
  root: string
  fields: string
  total: number
  completed: number
  updated: number
  skipped: number
  failed: number
  results: string
  error: string | null
  created_at: number
  finished_at: number | null
}

function parseRow(row: JobRow): ScraperJobView {
  let fields: ScraperJobView['fields'] = []
  let results: ScraperResult[] = []
  try {
    const parsedFields = JSON.parse(row.fields)
    if (Array.isArray(parsedFields)) fields = parsedFields
  } catch { /* corrupt history row keeps basic fields */ }
  try {
    const parsedResults = JSON.parse(row.results)
    if (Array.isArray(parsedResults)) {
      results = parsedResults
        .filter((item): item is Record<string, unknown> => !!item && typeof item === 'object')
        .map((item, index) => ({
          order: typeof item.order === 'number' ? item.order : index,
          path: String(item.path ?? ''),
          fileName: String(item.fileName ?? ''),
          status: item.status === 'updated' || item.status === 'skipped' || item.status === 'failed' ? item.status : 'failed',
          applied: Array.isArray(item.applied) ? item.applied.map(String) : [],
          missing: Array.isArray(item.missing) ? item.missing.map(String) : [],
          changes: Array.isArray(item.changes)
            ? item.changes
              .filter((change): change is Record<string, unknown> => !!change && typeof change === 'object')
              .map(change => ({
                field: String(change.field ?? ''),
                before: change.before === null || change.before === undefined ? null : String(change.before),
                after: change.after === null || change.after === undefined ? null : String(change.after),
              }))
            : [],
          ...(typeof item.title === 'string' ? { title: item.title } : {}),
          ...(item.matched && typeof item.matched === 'object' ? { matched: item.matched as ScraperResult['matched'] } : {}),
          ...(typeof item.error === 'string' ? { error: item.error } : {}),
        }))
    }
  } catch { /* corrupt results stay empty */ }
  return {
    id: row.id,
    status: row.status === 'running' || row.status === 'failed' ? row.status : 'done',
    root: row.root,
    fields,
    total: Number(row.total) || 0,
    completed: Number(row.completed) || 0,
    updated: Number(row.updated) || 0,
    skipped: Number(row.skipped) || 0,
    failed: Number(row.failed) || 0,
    results,
    createdAt: Number(row.created_at) || 0,
    ...(row.finished_at ? { finishedAt: Number(row.finished_at) } : {}),
    ...(row.error ? { error: row.error } : {}),
  }
}

export const musicScrapeJobStore = {
  save(job: ScraperJobView): void {
    ensureTables()
    initDb().prepare(`
      INSERT OR REPLACE INTO music_scrape_jobs
      (id, status, root, fields, total, completed, updated, skipped, failed, results, error, created_at, finished_at)
      VALUES (@id, @status, @root, @fields, @total, @completed, @updated, @skipped, @failed, @results, @error, @created_at, @finished_at)
    `).run({
      id: job.id,
      status: job.status,
      root: job.root,
      fields: JSON.stringify(job.fields ?? []),
      total: job.total,
      completed: job.completed,
      updated: job.updated,
      skipped: job.skipped,
      failed: job.failed,
      results: JSON.stringify(job.results ?? []),
      error: job.error ?? null,
      created_at: job.createdAt,
      finished_at: job.finishedAt ?? null,
    })
  },

  get(id: string): ScraperJobView | undefined {
    ensureTables()
    const row = initDb().prepare('SELECT * FROM music_scrape_jobs WHERE id = ?').get(id) as JobRow | undefined
    return row ? parseRow(row) : undefined
  },

  list(limit = 100): ScraperJobView[] {
    ensureTables()
    const rows = initDb()
      .prepare('SELECT * FROM music_scrape_jobs ORDER BY created_at DESC LIMIT ?')
      .all(Math.max(1, Math.min(200, limit))) as JobRow[]
    return rows.map(parseRow)
  },

  markInterrupted(): void {
    ensureTables()
    initDb().prepare(
      "UPDATE music_scrape_jobs SET status = 'failed', error = ?, finished_at = COALESCE(finished_at, ?) WHERE status = 'running'",
    ).run('服务重启，刮削任务未完成', Date.now())
  },
}
