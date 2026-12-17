import { lookup } from 'node:dns'
import { isIP } from 'node:net'
import ipaddr from 'ipaddr.js'
import { Agent, fetch as remoteFetch } from 'undici'
import { sourceEngine } from '../source-engine/index.js'
import type { MusicInfo } from '../adapters/common.js'
import type { Platform } from '../search/index.js'
import { navidromeClient } from '../navidrome/client.js'
import { library } from '../library/cache.js'
import { SpeakerError } from './mina.js'

export function publicAddress(address: string) {
  return ipaddr.isValid(address) && ipaddr.process(address).range() === 'unicast'
}

// Check the actual socket destination, not just a preliminary DNS query.
const publicAgent = new Agent({
  connections: 4,
  connect: {
    autoSelectFamily: false,
    lookup(host, options, done) {
      lookup(host, { family: options.family || 0, all: true }, (err, results) => {
        const target = results?.find((item) => publicAddress(item.address))
        if (err || !target) return done(err || new Error('blocked'), '', 0)
        done(null, target.address, target.family)
      })
    },
  },
})

function onlineUrl(value: string) {
  const url = new URL(value)
  const host = url.hostname.replace(/^\[|\]$/g, '')
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    (isIP(host) && !publicAddress(host))
  )
    throw new Error('blocked')
  return url
}

export type Track = { kind: 'nav'; id: string } | { kind: 'net'; platform: Platform; song: MusicInfo }
export type Media = { url: string; suffix: string; valid: () => boolean; online: boolean }

export async function resolveMedia(
  track: Track,
  step: (label: string, bad?: boolean) => void = () => {},
): Promise<Media> {
  if (track.kind === 'nav') {
    const client = navidromeClient
    const song = library.peekSong(track.id)
    if (!client.configured || !song) throw new SpeakerError('个人曲库已变更，请重新搜索')
    step(`Navidrome 曲库匹配 · ${song.suffix || '未知格式'}`)
    if (/^(mp4|mov|mkv|webm|m4v|avi)$/i.test(song.suffix || '')) throw new SpeakerError('音箱不支持视频')
    const url = new URL(client.streamUrl(track.id))
    if (song.suffix?.toLowerCase() !== 'mp3') {
      url.searchParams.set('format', 'mp3')
      url.searchParams.set('maxBitRate', '320')
    }
    step(url.searchParams.has('maxBitRate') ? '请求 Navidrome 转码 · MP3 320k' : '生成 Navidrome 原曲地址')
    return { url: url.href, suffix: 'mp3', valid: () => client === navidromeClient, online: false }
  }
  for (const quality of ['320k', '128k'] as const) {
    for (const src of sourceEngine.list()) {
      if (!src.enabled || src.status !== 'ready' || !src.sources[track.platform]?.qualitys?.includes(quality))
        continue
      const label = `${src.info?.name || src.id} · ${quality}`
      step(`尝试音源 · ${label}`)
      try {
        const value = await sourceEngine.getMusicUrlExact(src.id, track.platform, track.song, quality)
        const url = onlineUrl(value).href
        step(`取链成功 · ${label}`)
        return { url, suffix: 'mp3', valid: () => true, online: true }
      } catch {
        step(`取链失败 · ${label}`, true)
      }
    }
  }
  throw new SpeakerError('没有可用的网络播放地址，请检查音源或换一个版本')
}

export async function readMedia(media: Media, init: RequestInit = {}): Promise<Response> {
  try {
    let url = media.url
    const signal = AbortSignal.any([AbortSignal.timeout(3600000), ...(init.signal ? [init.signal] : [])])
    for (let hop = 0; hop < 5; hop++) {
      if (!media.valid()) break
      const headers = Object.fromEntries(new Headers(init.headers))
      const upstream = media.online
        ? await remoteFetch(onlineUrl(url), { dispatcher: publicAgent, headers, redirect: 'manual', signal })
        : await fetch(url, { headers, signal, redirect: 'error' })
      if (media.online && [301, 302, 303, 307, 308].includes(upstream.status)) {
        await upstream.body?.cancel()
        url = new URL(upstream.headers.get('location') || '', url).href
        continue
      }
      const type = upstream.headers.get('content-type') || 'audio/mpeg'
      if (
        media.valid() &&
        (upstream.status === 416 ||
          (upstream.ok && /^(audio\/|application\/octet-stream|binary\/octet-stream)/i.test(type)))
      ) {
        return upstream as Response
      }
      await upstream.body?.cancel()
      break
    }
  } catch {
    /* Do not leak signed upstream URLs to clients or logs. */
  }
  throw new Error('音频取流失败')
}
