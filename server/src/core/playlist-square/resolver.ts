import { resolveShareUrl } from './share-url.js'
import { kgPlaylistFeed, txPlaylistFeed, wyPlaylistFeed } from './feeds.js'
/**
 * 歌单广场 + URL 解析
 *
 * 歌单广场优先读取各平台自己的真实歌单广场/热榜（QQ 音乐/网易云/酷狗），
 * 只有平台不支持或真实榜单暂时不可用时才回退到关键词搜索。
 * resolveUrl 解析 5 平台分享 URL → platform+id → getSongListDetail。
 */
import { searchService, ALL_PLATFORMS, isPlatform, type Platform } from '../search/index.js'
import type { SongListItem } from '../adapters/common.js'
import { logger } from '../logger.js'

// 广场预设关键词（用户也可自己搜）
const SQUARE_KEYWORDS = ['经典', '流行', '华语', '怀旧']

const PLATFORM_FEEDS: Partial<Record<Platform, (limit: number) => Promise<SongListItem[]>>> = {
  tx: txPlaylistFeed,
  wy: wyPlaylistFeed,
  kg: kgPlaylistFeed,
}

const PLATFORM_LABELS: Record<Platform, string> = {
  kw: '酷我音乐',
  kg: '酷狗音乐',
  tx: 'QQ音乐',
  wy: '网易云音乐',
  mg: '咪咕音乐',
}

async function hotKeywords(platform?: Platform): Promise<{ keyword: string; items: SongListItem[] }[]> {
  const targets = platform ? [platform] : ALL_PLATFORMS
  const results: { keyword: string; items: SongListItem[] }[] = []
  for (const kw of SQUARE_KEYWORDS) {
    const agg = await searchService.searchSongListAggregate(kw, 1, targets)
    const items: SongListItem[] = []
    for (const r of agg.results) {
      if (r.ok) for (const item of r.list) items.push(item)
    }
    // 每个关键词最多取 12 个，避免过多
    results.push({ keyword: kw, items: items.slice(0, 12) })
  }
  return results
}

export const playlistSquare = {
  /** 按关键词搜歌单（不指定平台则全平台聚合） */
  async search(keyword: string, platforms?: Platform[]) {
    const targets = platforms?.length ? platforms : ALL_PLATFORMS
    return searchService.searchSongListAggregate(keyword, 1, targets)
  },

  /** 广场：读取各平台真实歌单广场；不支持或无数据的平台回退到关键词搜索 */
  async hot(platform?: Platform): Promise<{ keyword: string; items: SongListItem[] }[]> {
    if (platform && !PLATFORM_FEEDS[platform]) return hotKeywords(platform)
    const targets: Platform[] = platform ? [platform] : ['tx', 'wy', 'kg']
    const limit = platform ? 30 : 15
    const settled = await Promise.allSettled(
      targets.map(async (p) => ({ p, items: await PLATFORM_FEEDS[p]!(limit) })),
    )
    const groups: { keyword: string; items: SongListItem[] }[] = []
    for (const s of settled) {
      if (s.status === 'fulfilled') {
        if (s.value.items.length) {
          groups.push({ keyword: PLATFORM_LABELS[s.value.p], items: s.value.items })
        }
      } else {
        logger.warn(
          `[square] ${s.reason instanceof Error ? s.reason.message : String(s.reason)}`,
        )
      }
    }
    if (groups.length) return groups
    // 真实歌单榜单全部失败时保留原关键词搜索兜底，避免页面空白。
    return hotKeywords(platform)
  },

  /** 解析分享 URL → 歌单详情（含歌曲列表，可直接下载） */
  async resolveUrl(url: string) {
    const parsed = await resolveShareUrl(url)
    if (!parsed) throw new Error('无法识别歌单链接，请使用网易云/QQ音乐/酷狗/酷我/咪咕的歌单直链或网易云 163cn.tv 分享短链接')
    const detail = await searchService.getSongListDetail(parsed.platform, parsed.id)
    return { platform: parsed.platform, id: parsed.id, detail }
  },

  /** 直接按 platform+id 取歌单详情（广场卡片点击用） */
  async getDetail(platform: Platform, id: string) {
    return searchService.getSongListDetail(platform, id)
  },
}

export { parseShareUrl } from './share-url.js'

export { isPlatform, ALL_PLATFORMS }
