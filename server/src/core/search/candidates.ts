import { randomBytes } from 'node:crypto'
import {
  genreLabel, INVALID_TAG_CHAR, providerTagText, PROVIDER_POSITIVE_TAGS, PROVIDER_TEXT_TAGS,
  releaseDate, releasePosition, type MusicInfo,
} from '../adapters/common.js'
import { fetchGenre, fetchLyric } from '../adapters/metadata.js'
import { candidateMgLyricUrl } from '../adapters/mg/lyric.js'
import { taskImageUrl } from '../download/task-view.js'
import { searchService, type Platform } from './index.js'

const PER_PLATFORM = 4
const MAX_RECEIPTS = 1000
const RECEIPT_TTL_MS = 5 * 60_000
const MAX_CONCURRENT_LYRIC_REQUESTS = 8
const MAX_LYRICS = 32_768 // local track tag limit

type CandidateTags = Partial<
  Record<'title' | 'artist' | 'album' | 'date' | 'genre' | 'tags' | (typeof PROVIDER_TEXT_TAGS)[number], string> &
  Record<'trackNumber' | 'discNumber' | (typeof PROVIDER_POSITIVE_TAGS)[number], number> &
  { compilation: 0 | 1 }
>

function candidateTags(song: MusicInfo, date?: string, trackNumber?: string, discNumber?: string): CandidateTags {
  const tags: CandidateTags = {}
  const title = providerTagText(song.name), artist = providerTagText(song.singer), album = providerTagText(song.albumName)
  if (title !== undefined) tags.title = title
  if (artist !== undefined) tags.artist = artist
  if (album !== undefined) tags.album = album
  if (date !== undefined) tags.date = date
  if (trackNumber !== undefined) tags.trackNumber = Number(trackNumber)
  if (discNumber !== undefined) tags.discNumber = Number(discNumber)
  const supplied = song.tags
  if (!supplied || typeof supplied !== 'object') return tags
  for (const key of PROVIDER_TEXT_TAGS) {
    const value = Object.hasOwn(supplied, key) ? providerTagText(supplied[key]) : undefined
    if (value !== undefined) tags[key] = value
  }
  for (const key of PROVIDER_POSITIVE_TAGS) {
    const value = Object.hasOwn(supplied, key) ? releasePosition(supplied[key]) : undefined
    if (value !== undefined) tags[key] = Number(value)
  }
  const genre = Object.hasOwn(supplied, 'genre') ? genreLabel(supplied.genre) : undefined
  if (genre !== undefined) tags.genre = genre
  const customTags = Object.hasOwn(supplied, 'tags') ? supplied.tags : undefined
  if (typeof customTags === 'string') {
    const value = customTags.trim()
    if (value && value.length <= 4096 && !INVALID_TAG_CHAR.test(value)) tags.tags = value
  }
  const compilation = Object.hasOwn(supplied, 'compilation') ? supplied.compilation : undefined
  if (compilation === 0 || compilation === '0' || compilation === false) tags.compilation = 0
  if (compilation === 1 || compilation === '1' || compilation === true) tags.compilation = 1
  return tags
}

export interface CandidateDependencies {
  search: typeof searchService.searchAggregate
  lyric: typeof fetchLyric
  genre: typeof fetchGenre
  now: () => number
}

/** Only provider data needed by the lyric adapter is retained, never client-supplied fields. */
function lyricTrack(platform: Platform, track: MusicInfo): MusicInfo | undefined {
  if (platform !== track.source) return
  const id = typeof track.songmid === 'number' && Number.isSafeInteger(track.songmid) && track.songmid > 0
    ? String(track.songmid) : track.songmid
  if (typeof id !== 'string' || !id || id.length > 64 || /[^a-z\d]/iu.test(id)) return
  const base = { songmid: id, source: platform, name: '', singer: '', types: [], _types: {} }
  switch (platform) {
    case 'kw':
    case 'wy':
      return /[1-9]/u.test(id) && !/[^\d]/u.test(id) && id.length <= 20 ? base : undefined
    case 'tx':
      return id.length === 14 ? base : undefined
    case 'kg':
      if (/[^\d]/u.test(id) || id.length > 20 || !/[1-9]/u.test(id)
        || typeof track.hash !== 'string' || track.hash.length !== 32 || /[^a-f\d]/iu.test(track.hash)
        || typeof track.name !== 'string' || !track.name.trim() || track.name.length > 2048 || INVALID_TAG_CHAR.test(track.name)) return
      return { ...base, hash: track.hash, name: track.name, interval: track.interval }
    case 'mg': {
      const lrcUrl = candidateMgLyricUrl(track.lrcUrl)
      const mrcUrl = candidateMgLyricUrl(track.mrcUrl)
      if (lrcUrl || mrcUrl) return { ...base, lrcUrl, mrcUrl }
    }
  }
}

export function availableLyrics(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > MAX_LYRICS || INVALID_TAG_CHAR.test(value)) return
  const lyric = value.trim()
  if (!lyric || /^<(?:!doctype|html|head|body|script|\?xml)\b/iu.test(lyric)) return
  const hasWords = lyric.split(/\r\n?|\n/u).some(line => {
    const words = line.replace(/^\s*(?:\[[\d.:]+\]\s*)+/u, '').trim()
    return words && !/^\[[a-z]+:/iu.test(words) && !/^(?:暂无歌词|暂无作词|纯音乐，请欣赏)[。！!]?$/u.test(words)
  })
  if (hasWords) return lyric
}

export function validCandidateId(value: unknown): value is string {
  return typeof value === 'string' && value.length === 32 && !/[^a-zA-Z0-9_-]/u.test(value)
}

function issueReceipt<T>(pool: Map<string, T>, entry: T): string {
  if (pool.size >= MAX_RECEIPTS) pool.delete(pool.keys().next().value!)
  const id = randomBytes(24).toString('base64url')
  pool.set(id, entry)
  return id
}

export function createTrackCandidateLookup(overrides: Partial<CandidateDependencies> = {}) {
  const { search = searchService.searchAggregate, lyric = fetchLyric, genre = fetchGenre, now = Date.now } = overrides
  const lyricReceipts = new Map<string, { platform: Platform; track: MusicInfo; expiresAt: number }>()
  const coverReceipts = new Map<string, { url: string; expiresAt: number }>()
  let inFlight = 0

  return {
    async search(keyword: string, limit = PER_PLATFORM) {
      const results = await search(keyword, 1, undefined, limit)
      const issuedAt = now()
      for (const pool of [lyricReceipts, coverReceipts]) {
        for (const [id, entry] of pool) {
          if (entry.expiresAt <= issuedAt) pool.delete(id)
        }
      }
      return {
        keyword: results.keyword,
        page: results.page,
        results: results.results.map(({ list, platform, ok, total, error }) => ({
          platform, ok, total,
          ...(!ok && error ? { error: 'search failed' } : {}),
          list: (ok ? list.slice(0, limit) : []).map(song => {
            const expiresAt = issuedAt + RECEIPT_TTL_MS
            const source = lyricTrack(platform, song)
            const image = song.source === platform ? taskImageUrl(song.img) : null
            const candidateId = source ? issueReceipt(lyricReceipts, { platform, track: source, expiresAt }) : undefined
            const coverCandidateId = image ? issueReceipt(coverReceipts, { url: image, expiresAt }) : undefined
            const date = releaseDate(song.date)
            const trackNumber = releasePosition(song.trackNumber), discNumber = releasePosition(song.discNumber)
            // Public candidate data is for the edit form, not provider lyric/source internals.
            return {
              name: song.name, singer: song.singer, albumName: song.albumName, img: song.img,
              ...(date ? { date } : {}), ...(trackNumber ? { trackNumber } : {}), ...(discNumber ? { discNumber } : {}),
              tags: candidateTags(song, date, trackNumber, discNumber),
              ...(candidateId ? { candidateId } : {}), ...(coverCandidateId ? { coverCandidateId } : {}),
            }
          }),
        })),
      }
    },

    takeCoverUrl(candidateId: string): string | undefined {
      const selected = coverReceipts.get(candidateId)
      if (!selected) return
      // Claim before preparing so concurrent replays cannot trigger another fetch.
      coverReceipts.delete(candidateId)
      if (selected.expiresAt > now()) return selected.url
    },

    async lyrics(candidateId: string): Promise<{ lyrics?: string }> {
      const selected = lyricReceipts.get(candidateId)
      if (!selected) return {}
      // A receipt may trigger at most one provider lookup, even with concurrent replays.
      if (selected.expiresAt <= now()) { lyricReceipts.delete(candidateId); return {} }
      if (inFlight >= MAX_CONCURRENT_LYRIC_REQUESTS) return {}
      lyricReceipts.delete(candidateId)
      inFlight++
      try {
        const text = availableLyrics((await lyric(selected.platform, selected.track, { candidateOnly: true }))?.lyric)
        return text ? { lyrics: text } : {}
      } catch {
        return {}
      } finally {
        inFlight--
      }
    },

    async genre(candidateId: string): Promise<{ genre?: string }> {
      const selected = lyricReceipts.get(candidateId)
      if (!selected || selected.expiresAt <= now()) return {}
      try {
        const label = genreLabel(await genre(selected.platform, selected.track))
        return label ? { genre: label } : {}
      } catch {
        return {}
      }
    },
  }
}
