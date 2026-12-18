import { INVALID_TAG_CHAR, type MusicInfo } from '../adapters/common.js'
import { fetchLyric } from '../adapters/metadata.js'
import { searchService } from './index.js'

type Dependencies = {
  lyric?: typeof fetchLyric
  search?: typeof searchService.searchPlatform
}

const identifier = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= 64 && /^[a-zA-Z0-9]+$/.test(value)
const title = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= 2048 && !INVALID_TAG_CHAR.test(value)

/** Fetch lyrics for a known provider recording, ignoring all client-supplied URLs. */
export async function clientLyrics(body: unknown, deps: Dependencies = {}): Promise<string | null> {
  const { lyric = fetchLyric, search = searchService.searchPlatform } = deps
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null
  const { platform, musicInfo } = body as { platform?: unknown; musicInfo?: unknown }
  if (
    !['wy', 'kw', 'tx', 'kg', 'mg'].includes(String(platform)) ||
    !musicInfo ||
    typeof musicInfo !== 'object' ||
    Array.isArray(musicInfo)
  )
    return null
  const input = musicInfo as Record<string, unknown>
  const songmid =
    typeof input.songmid === 'number' && Number.isSafeInteger(input.songmid) && input.songmid > 0
      ? String(input.songmid)
      : input.songmid
  if (!identifier(songmid)) return null
  const source = platform as Parameters<typeof fetchLyric>[0]
  let track: MusicInfo | undefined
  if (source === 'wy' || source === 'kw') {
    if (!/^[1-9]\d{0,19}$/.test(songmid)) return null
    track = { source, songmid, name: '', singer: '', types: [], _types: {} }
  } else if (source === 'tx') {
    if (!/^[a-zA-Z0-9]{14}$/.test(songmid)) return null
    track = { source, songmid, name: '', singer: '', types: [], _types: {} }
  } else if (source === 'kg') {
    if (
      !/^[1-9]\d{0,19}$/.test(songmid) ||
      typeof input.hash !== 'string' ||
      !/^[a-fA-F0-9]{32}$/.test(input.hash) ||
      !title(input.name)
    )
      return null
    track = {
      source,
      songmid,
      name: input.name,
      singer: '',
      hash: input.hash,
      interval: typeof input.interval === 'string' && input.interval.length <= 16 ? input.interval : undefined,
      types: [],
      _types: {},
    }
  } else {
    if (!/^[1-9]\d{0,19}$/.test(songmid) || !title(input.name)) return null
    try {
      const found = await search('mg', input.name.trim(), 1, 20)
      const original = found.list.find((song) => String(song.songmid) === songmid)
      if (!original) return null
      track = original
    } catch {
      return null
    }
  }
  if (!track) return null
  try {
    const result = await lyric(source, track, { candidateOnly: true })
    return result?.lyric ?? null
  } catch {
    return null
  }
}
