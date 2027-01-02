import { genreLabel, type MusicInfo } from '../common.js'
import { httpFetch } from '../http.js'

interface TxSongDetailResponse {
  songinfo?: {
    data?: {
      info?: {
        genre?: { content?: Array<{ value?: unknown }> }
      }
    }
  }
}

/** Parse the human-readable genre labels from QQ's song detail response. */
export function parseTxGenre(body: unknown): string | null {
  const content = (body as TxSongDetailResponse | undefined)?.songinfo?.data?.info?.genre?.content
  if (!Array.isArray(content)) return null
  const labels = [...new Set(content.map(entry => genreLabel(entry?.value)).filter((value): value is string => !!value))]
  return labels.length ? labels.join('、') : null
}

/** QQ search's numeric genre is only a category code; detail exposes the display label. */
export async function getTxGenre(musicInfo: Pick<MusicInfo, 'songmid'>): Promise<string | null> {
  const mid = typeof musicInfo.songmid === 'number' ? String(musicInfo.songmid) : musicInfo.songmid
  if (typeof mid !== 'string' || !/^[0-9a-zA-Z]{14}$/u.test(mid)) return null
  const data = {
    comm: { ct: '24', cv: '0' },
    songinfo: {
      method: 'get_song_detail_yqq',
      param: { song_type: 0, song_mid: mid },
      module: 'music.pf_song_detail_svr',
    },
  }
  const url = `https://u.y.qq.com/cgi-bin/musicu.fcg?data=${encodeURIComponent(JSON.stringify(data))}`
  const { body } = await httpFetch<unknown>(url, { headers: { 'User-Agent': 'Mozilla/5.0' } }).promise
  return parseTxGenre(body)
}
