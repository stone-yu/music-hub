import type Database from 'better-sqlite3'
import { initDb } from './index.js'

export interface LocalTrackIndex {
  get(fileKey: string, fingerprint: string): unknown
  put(fileKey: string, fingerprint: string, summary: unknown): void
}

const MAX_ROWS = 4096
const MAX_ENTRY_BYTES = 32 * 1024
// Bump whenever the summary schema, extraction semantics, or FFprobe options change.
const SCHEMA_VERSION = 1

export function createLocalTrackIndex(openDb: () => Database.Database, maxRows = MAX_ROWS): LocalTrackIndex {
  let statements: ReturnType<typeof prepare> | undefined
  function prepare(db: Database.Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS local_track_metadata_index (
        id INTEGER PRIMARY KEY,
        file_key TEXT NOT NULL UNIQUE,
        fingerprint TEXT NOT NULL,
        schema_version INTEGER NOT NULL,
        summary TEXT NOT NULL
      );
    `)
    const get = db.prepare('SELECT summary FROM local_track_metadata_index WHERE file_key = ? AND fingerprint = ? AND schema_version = ?')
    const put = db.prepare('INSERT OR REPLACE INTO local_track_metadata_index (file_key, fingerprint, schema_version, summary) VALUES (?, ?, ?, ?)')
    const prune = db.prepare(`DELETE FROM local_track_metadata_index WHERE id <= (
      SELECT id FROM local_track_metadata_index ORDER BY id DESC LIMIT 1 OFFSET ?
    )`)
    return {
      get,
      put: db.transaction((fileKey: string, fingerprint: string, json: string) => {
        put.run(fileKey, fingerprint, SCHEMA_VERSION, json)
        prune.run(maxRows)
      }),
    }
  }
  const ready = () => (statements ??= prepare(openDb()))
  return {
    get(fileKey, fingerprint) {
      const result = ready().get.get(fileKey, fingerprint, SCHEMA_VERSION) as { summary: string } | undefined
      if (!result || Buffer.byteLength(result.summary) > MAX_ENTRY_BYTES) return undefined
      try { return JSON.parse(result.summary) } catch { return undefined }
    },
    put(fileKey, fingerprint, summary) {
      const json = JSON.stringify(summary)
      if (typeof json === 'string' && Buffer.byteLength(json) <= MAX_ENTRY_BYTES) ready().put(fileKey, fingerprint, json)
    },
  }
}

// Opening SQLite and creating the table are lazy; startup never walks the media library.
export const localTrackIndex = createLocalTrackIndex(initDb)
