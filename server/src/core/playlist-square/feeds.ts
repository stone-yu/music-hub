/**
 * 各平台真实歌单广场/热榜歌单数据（不是按关键词搜歌单）。
 * 每个平台直接读取该渠道自己的歌单推荐列表，保留真实名称、封面、播放量。
 */
import { httpFetch } from '../adapters/http.js'
import { dateFormat, decodeName, formatPlayCount, type SongListItem } from '../adapters/common.js'

interface TxPlaylistDiss {
  dissid?: string | number
  dissname?: string
  imgurl?: string
  introduction?: string
  listennum?: number
  createtime?: string
  creator?: { name?: string }
}

interface TxPlaylistResponse {
  code?: number
  data?: { list?: TxPlaylistDiss[] }
}

interface WyPlaylistItem {
  id?: number | string
  name?: string
  coverImgUrl?: string
  description?: string
  playCount?: number
  trackCount?: number
  createTime?: number
  creator?: { nickname?: string }
}

interface WyPlaylistResponse {
  code?: number
  playlists?: WyPlaylistItem[]
}

interface KgPlaylistItem {
  specialid?: number | string
  specialname?: string
  imgurl?: string
  playcount?: number
  songcount?: number
  intro?: string
  publishtime?: string
  username?: string
  singername?: string
}

interface KgPlistResponse {
  plist?: { list?: { info?: KgPlaylistItem[] } }
}

function cleanHtml(value: string | null | undefined): string {
  return decodeName(decodeName(value ?? '')).replace(/<br\s*\/?>/gi, '\n').trim()
}

/** QQ 音乐「歌单广场」热门歌单（sortId=5）。返回真实歌单名、封面和播放量。 */
export async function txPlaylistFeed(limit = 30): Promise<SongListItem[]> {
  const count = Math.max(1, Math.min(100, Math.trunc(limit)))
  const url =
    'https://c.y.qq.com/splcloud/fcgi-bin/fcg_get_diss_by_tag.fcg' +
    `?picmid=1&rnd=${Date.now()}&g_tk=5381&jsonpCallback=getPlaylist&loginUin=0&hostUin=0` +
    '&format=json&inCharset=utf8&outCharset=utf-8&notice=0&platform=yqq.json&needNewCode=0' +
    `&categoryId=10000000&sortId=5&sin=0&ein=${count - 1}`
  const { body } = await httpFetch<TxPlaylistResponse>(url, {
    headers: {
      'User-Agent':
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      Referer: 'https://y.qq.com/n/yqq/playlist',
    },
  }).promise
  if (body.code !== 0) {
    throw new Error(`QQ音乐歌单广场返回异常（code=${String(body.code)}）`)
  }
  const result: SongListItem[] = []
  for (const item of (body.data?.list ?? []).slice(0, count)) {
    const id = String(item.dissid ?? '').trim()
    const name = cleanHtml(item.dissname)
    if (!id || !name) continue
    result.push({
      id,
      name,
      author: cleanHtml(item.creator?.name),
      img: item.imgurl || null,
      desc: cleanHtml(item.introduction),
      total: 0,
      play_count: formatPlayCount(item.listennum),
      time: item.createtime ?? '',
      source: 'tx',
    })
  }
  return result
}

/** 网易云音乐「歌单广场」热门歌单（order=hot）。 */
export async function wyPlaylistFeed(limit = 30): Promise<SongListItem[]> {
  const count = Math.max(1, Math.min(100, Math.trunc(limit)))
  const url =
    `https://music.163.com/api/playlist/list?cat=${encodeURIComponent('全部')}` +
    `&order=hot&limit=${count}&offset=0`
  const { body } = await httpFetch<WyPlaylistResponse>(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0',
      Referer: 'https://music.163.com/',
    },
  }).promise
  if (body.code !== 200) {
    throw new Error(`网易云歌单广场返回异常（code=${String(body.code)}）`)
  }
  const result: SongListItem[] = []
  for (const item of (body.playlists ?? []).slice(0, count)) {
    const id = String(item.id ?? '').trim()
    const name = cleanHtml(item.name)
    if (!id || !name) continue
    result.push({
      id,
      name,
      author: cleanHtml(item.creator?.nickname),
      img: item.coverImgUrl || null,
      desc: cleanHtml(item.description),
      total: item.trackCount ?? 0,
      play_count: formatPlayCount(item.playCount),
      time: dateFormat(item.createTime),
      source: 'wy',
    })
  }
  return result
}

/** 酷狗音乐移动端歌单热榜（plist/index）。 */
export async function kgPlaylistFeed(limit = 30): Promise<SongListItem[]> {
  const count = Math.max(1, Math.min(100, Math.trunc(limit)))
  const { body } = await httpFetch<KgPlistResponse>(
    'http://m.kugou.com/plist/index?json=true&page=1',
    {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 Mobile/15E148 Safari/604.1',
        Referer: 'http://m.kugou.com/',
      },
    },
  ).promise
  const result: SongListItem[] = []
  for (const item of (body.plist?.list?.info ?? []).slice(0, count)) {
    const specialId = String(item.specialid ?? '').trim()
    const name = cleanHtml(item.specialname)
    if (!specialId || !name) continue
    const image = (item.imgurl ?? '').replace(/\{size\}/g, '400')
    result.push({
      id: `id_${specialId}`,
      name,
      author: decodeName(item.username ?? item.singername ?? ''),
      img: image || null,
      desc: cleanHtml(item.intro),
      total: item.songcount ?? 0,
      play_count: formatPlayCount(item.playcount),
      time: item.publishtime ?? '',
      source: 'kg',
    })
  }
  return result
}
