import { randomBytes } from 'node:crypto'
import { releaseDate, releasePosition, type MusicInfo } from '../adapters/common.js'
import { fetchLyric } from '../adapters/metadata.js'
import { candidateMgLyricUrl } from '../adapters/mg/lyric.js'
import { searchService, type Platform } from './index.js'

const PER_PLATFORM = 4
const MAX_RECEIPTS = 1000
const RECEIPT_TTL_MS = 5 * 60_000
const MAX_CONCURRENT_LYRIC_REQUESTS = 8
const MAX_LYRICS = 32_768 // local track tag limit
const INVALID_TAG_CHAR = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u

export interface CandidateDependencies {
  search: typeof searchService.searchAggregate
  lyric: typeof fetchLyric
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

function availableLyrics(value: unknown): string | undefined {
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

export function createTrackCandidateLookup(overrides: Partial<CandidateDependencies> = {}) {
  const { search = searchService.searchAggregate, lyric = fetchLyric, now = Date.now } = overrides
  const receipts = new Map<string, { platform: Platform; track: MusicInfo; expiresAt: number }>()
  let inFlight = 0

  return {
    async search(keyword: string, limit = PER_PLATFORM) {
      const results = await search(keyword, 1, undefined, limit)
      const issuedAt = now()
      for (const [id, entry] of receipts) {
        if (entry.expiresAt <= issuedAt) receipts.delete(id)
      }
      return {
        ...results,
        results: results.results.map(({ list, ...result }) => ({
          ...result,
          list: (result.ok ? list.slice(0, limit) : []).map(song => {
            const source = lyricTrack(result.platform, song)
            let candidateId: string | undefined
            if (source) {
              if (receipts.size >= MAX_RECEIPTS) receipts.delete(receipts.keys().next().value!)
              candidateId = randomBytes(24).toString('base64url')
              receipts.set(candidateId, { platform: result.platform, track: source, expiresAt: issuedAt + RECEIPT_TTL_MS })
            }
            const date = releaseDate(song.date)
            const trackNumber = releasePosition(song.trackNumber), discNumber = releasePosition(song.discNumber)
            // Public candidate data is for the edit form, not provider lyric/source internals.
            return {
              name: song.name, singer: song.singer, albumName: song.albumName, img: song.img,
              ...(date ? { date } : {}), ...(trackNumber ? { trackNumber } : {}), ...(discNumber ? { discNumber } : {}), ...(candidateId ? { candidateId } : {}),
            }
          }),
        })),
      }
    },

    async lyrics(candidateId: string): Promise<{ lyrics?: string }> {
      const selected = receipts.get(candidateId)
      if (!selected) return {}
      // A receipt may trigger at most one provider lookup, even with concurrent replays.
      if (selected.expiresAt <= now()) { receipts.delete(candidateId); return {} }
      if (inFlight >= MAX_CONCURRENT_LYRIC_REQUESTS) return {}
      receipts.delete(candidateId)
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
  }
}
