import {
  genreLabel, INVALID_TAG_CHAR, releaseDate, releasePosition, type MusicInfo,
} from '../adapters/common.js'
import { createTrackCandidateLookup } from '../search/candidates.js'
import { sourceEngine } from '../source-engine/index.js'
import { taskImageUrl } from './task-view.js'

export interface DownloadTagMetadata {
  albumArtist?: string | null
  genre?: string | null
  date?: string | null
  trackNumber?: number | null
  trackTotal?: number | null
  discNumber?: number | null
  discTotal?: number | null
  composer?: string | null
  lyricist?: string | null
  language?: string | null
  isrc?: string | null
  bpm?: number | null
  compilation?: number | null
  publisher?: string | null
  copyright?: string | null
  comment?: string | null
  tags?: string | null
}

export interface DownloadMetadataEnrichment {
  album?: string | null
  meta: Partial<DownloadTagMetadata>
  coverUrl?: string | null
  lyric?: string | null
}

type CandidateLookup = ReturnType<typeof createTrackCandidateLookup>
type CandidateSong = {
  name?: string
  singer?: string
  albumName?: string
  img?: string | null
  date?: string
  trackNumber?: string
  discNumber?: string
  candidateId?: string
  tags?: Record<string, unknown>
}
type CandidateEntry = { song: CandidateSong }

const TAG_KEYS: readonly (keyof DownloadTagMetadata)[] = [
  'albumArtist', 'genre', 'date', 'trackNumber', 'trackTotal', 'discNumber', 'discTotal',
  'composer', 'lyricist', 'language', 'isrc', 'bpm', 'compilation', 'publisher', 'copyright',
  'comment', 'tags',
]

function cleanText(value: unknown, maxLength = 2048): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > maxLength || INVALID_TAG_CHAR.test(trimmed)) return null
  return trimmed
}

function positiveInt(value: unknown): number | null {
  const parsed = typeof value === 'string' && /^\d{1,4}$/u.test(value) ? Number(value)
    : typeof value === 'number' ? value : NaN
  return Number.isInteger(parsed) && parsed > 0 && parsed <= 9999 ? parsed : null
}

function compilationFlag(value: unknown): number | null {
  if (value === 1 || value === '1' || value === true) return 1
  if (value === 0 || value === '0' || value === false) return 0
  return null
}

function metaFromFields(fields: {
  albumArtist?: unknown
  genre?: unknown
  date?: unknown
  trackNumber?: unknown
  trackTotal?: unknown
  discNumber?: unknown
  discTotal?: unknown
  composer?: unknown
  lyricist?: unknown
  language?: unknown
  isrc?: unknown
  bpm?: unknown
  compilation?: unknown
  publisher?: unknown
  copyright?: unknown
  comment?: unknown
  tags?: unknown
}, artistFallback?: string | null): DownloadTagMetadata {
  return {
    albumArtist: cleanText(fields.albumArtist) ?? cleanText(artistFallback),
    genre: genreLabel(fields.genre) ?? null,
    date: releaseDate(fields.date) ?? null,
    trackNumber: positiveInt(fields.trackNumber),
    trackTotal: positiveInt(fields.trackTotal),
    discNumber: positiveInt(fields.discNumber),
    discTotal: positiveInt(fields.discTotal),
    composer: cleanText(fields.composer),
    lyricist: cleanText(fields.lyricist),
    language: cleanText(fields.language),
    isrc: cleanText(fields.isrc),
    bpm: positiveInt(fields.bpm),
    compilation: compilationFlag(fields.compilation),
    publisher: cleanText(fields.publisher),
    copyright: cleanText(fields.copyright),
    comment: cleanText(fields.comment),
    tags: cleanText(fields.tags, 4096),
  }
}

/** Merge provider tags from the original request and the actual resolved provider track. */
export function collectProviderDownloadMeta(primary: MusicInfo, effective: MusicInfo): DownloadTagMetadata {
  const primaryTags = (primary.tags && typeof primary.tags === 'object' ? primary.tags : {}) as Record<string, unknown>
  const effectiveTags = (effective.tags && typeof effective.tags === 'object' ? effective.tags : {}) as Record<string, unknown>
  const merged = { ...primaryTags, ...effectiveTags }
  return metaFromFields({
    ...merged,
    date: merged.date ?? effective.date ?? primary.date,
    trackNumber: merged.trackNumber ?? releasePosition(effective.trackNumber) ?? releasePosition(primary.trackNumber),
    discNumber: merged.discNumber ?? releasePosition(effective.discNumber) ?? releasePosition(primary.discNumber),
  }, cleanText(primary.singer) ?? cleanText(effective.singer))
}

export function mergeDownloadTagMeta(base: DownloadTagMetadata, extra: Partial<DownloadTagMetadata>): DownloadTagMetadata {
  const result: DownloadTagMetadata = {}
  for (const key of TAG_KEYS) {
    const first = base[key]
    const second = extra[key]
    const value = first === null || first === undefined || first === '' ? second : first
    if (value !== null && value !== undefined && value !== '') (result as Record<string, unknown>)[key] = value
  }
  return result
}

function normalized(value: unknown): string {
  return String(value ?? '').normalize('NFKC').toLowerCase().replace(/[\s\-_.,，。:：;；'"“”‘’()（）[\]【】]/gu, '')
}

function chooseBest(entries: CandidateEntry[], primary: MusicInfo): CandidateEntry | undefined {
  const title = normalized(primary.name)
  const artist = normalized(primary.singer)
  let best: CandidateEntry | undefined
  let bestScore = 0
  for (const entry of entries) {
    const candidateTitle = normalized(entry.song.name)
    const candidateArtist = normalized(entry.song.singer)
    let score = 0
    if (title && candidateTitle) {
      if (candidateTitle === title) score += 100
      else if (candidateTitle.includes(title) || title.includes(candidateTitle)) score += 60
      else if (title.length >= 2 && candidateTitle.length >= 2 && title.slice(0, 2) === candidateTitle.slice(0, 2)) score += 10
    }
    if (artist && candidateArtist) {
      if (candidateArtist === artist) score += 50
      else if (candidateArtist.includes(artist) || artist.includes(candidateArtist)) score += 25
    }
    if (score > bestScore) {
      bestScore = score
      best = entry
    }
  }
  return bestScore > 0 ? best : undefined
}

function candidateMeta(song: CandidateSong): DownloadTagMetadata {
  const raw = (song.tags && typeof song.tags === 'object' ? song.tags : {}) as Record<string, unknown>
  return metaFromFields({
    ...raw,
    albumArtist: raw.albumArtist ?? song.singer,
    date: raw.date ?? song.date,
    trackNumber: raw.trackNumber ?? song.trackNumber,
    discNumber: raw.discNumber ?? song.discNumber,
  }, cleanText(song.singer))
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    promise,
    new Promise<undefined>(resolve => {
      timer = setTimeout(() => resolve(undefined), ms)
      timer.unref?.()
    }),
  ]).finally(() => { if (timer) clearTimeout(timer) })
}

interface EnricherOptions {
  createLookup?: () => CandidateLookup
  hasReadySources?: () => boolean
  timeoutMs?: number
}

/** Best-effort metadata enrichment using aggregate candidates; never fails the download. */
export function createDownloadMetadataEnricher(options: EnricherOptions = {}) {
  const createLookup = options.createLookup ?? (() => createTrackCandidateLookup())
  const hasReadySources = options.hasReadySources ?? (() => sourceEngine.list().some(source => source.enabled && source.status === 'ready'))
  const timeoutMs = options.timeoutMs ?? 8_000
  return async function enrich(
    primary: MusicInfo,
    _effective: MusicInfo,
    needs: { cover?: boolean; lyric?: boolean } = {},
  ): Promise<DownloadMetadataEnrichment> {
    if (!hasReadySources()) return { meta: {} }
    const keyword = `${primary.name ?? ''} ${primary.singer ?? ''}`.trim().slice(0, 150)
    if (!keyword) return { meta: {} }
    try {
      const lookup = createLookup()
      const result = await withTimeout(lookup.search(keyword, 2), timeoutMs)
      if (!result) return { meta: {} }
      const entries: CandidateEntry[] = []
      for (const group of Array.isArray(result.results) ? result.results : []) {
        if (!group || group.ok === false || !Array.isArray(group.list)) continue
        for (const song of group.list) {
          if (song && typeof song === 'object') entries.push({ song: song as CandidateSong })
        }
      }
      const best = chooseBest(entries, primary)
      if (!best) return { meta: {} }
      const meta = candidateMeta(best.song)
      let lyric: string | null = null
      if (needs.lyric && best.song.candidateId) {
        const fetched = await withTimeout(lookup.lyrics(best.song.candidateId), timeoutMs).catch(() => undefined)
        lyric = cleanText(fetched?.lyrics, 32_768)
      }
      const coverUrl = needs.cover ? taskImageUrl(best.song.img) : null
      return {
        album: cleanText(best.song.albumName),
        meta: Object.fromEntries(Object.entries(meta).filter(([, value]) => value !== null && value !== undefined)),
        ...(coverUrl ? { coverUrl } : {}),
        ...(lyric ? { lyric } : {}),
      }
    } catch {
      return { meta: {} }
    }
  }
}

export const enrichDownloadMetadata = createDownloadMetadataEnricher()
