// Xiaomi protocol adapted from TrackFerry 1.25.0 (MIT), see docs/xiaoai.md.
/*!
 * MIT License — Copyright (c) 2026 madrays
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
import { createHash, randomBytes } from 'node:crypto'
import { actionPath, directiveForm, validDid } from './miot.js'

const account = 'https://account.xiaomi.com'
const mina = 'https://api2.mina.mi.com'
const id = () => randomBytes(16).toString('hex')
const musicModels = new Set(
  'X08C X08E X8S X8F X4B LX05 OH11 OH2 OH2P QH2P K03 X6A LX04 L05B L05C LX06 L06A X08A X10A L15A L16A L17A'.split(
    ' ',
  ),
)
export type Session = { uid: string; token: string; did: string; miot?: { token: string; ssecurity: string } }
export type Speaker = { id: string; name: string; hardware: string; presence: string; miotDid?: string }
export type Pairing = { did: string; image: string; pollUrl: string; expires: number }
export type Command = { method: string; message: Record<string, unknown> }
export class SpeakerError extends Error {}

function trusted(input: string) {
  const u = new URL(input)
  if (u.protocol !== 'https:' || u.port || u.username || u.password || !/(^|\.)(mi|xiaomi)\.com$/.test(u.hostname))
    throw new SpeakerError('小米授权地址异常')
  return u.href
}

async function decode(r: Response) {
  if (r.status === 401 || r.status === 403) throw new SpeakerError('小米授权已失效，请重新扫码')
  if (!r.ok) throw new SpeakerError(`小米服务暂不可用 (${r.status})`)
  const text = (await r.text())
    .replace(/^\s*&&&START&&&/, '')
    .replace(/("(?:nonce|userId)"\s*:\s*)(-?\d+)(?=\s*[,}])/g, '$1"$2"')
  return text.trim() ? JSON.parse(text) : {}
}

export function playCommand(hardware: string, url: string, mode = 'auto'): Command {
  if (mode === 'url' || (mode === 'auto' && !musicModels.has(hardware.toUpperCase()))) {
    return { method: 'player_play_url', message: { url, type: 2, media: 'app_ios' } }
  }
  const audioId = '1732418460076477549'
  const music = JSON.stringify({
    play_behavior: 'REPLACE_ALL',
    payload: {
      audio_type: mode === 'music_type' ? 'MUSIC' : '',
      audio_items: [
        {
          item_id: { audio_id: audioId, cp: { album_id: '-1', episode_index: 0, id: '355454500', name: 'xiaowei' } },
          stream: { url },
        },
      ],
      list_params: { listId: '-1', loadmore_offset: 0, origin: 'xiaowei', type: 'MUSIC' },
    },
  })
  return { method: 'player_play_music', message: { startaudioid: audioId, music } }
}

export class Mina {
  constructor(private request: typeof fetch = fetch) {}

  private call(url: string, did: string, cookie = '', body?: URLSearchParams, timeout = 10000) {
    const headers = new Headers({
      'User-Agent': `Android-7.1.1-1.0.0-ONEPLUS A3010-136-${did} APP/xiaomi.smarthome APPV/62830`,
    })
    if (cookie) headers.set('Cookie', cookie)
    return this.request(trusted(url), {
      method: body ? 'POST' : 'GET',
      body,
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeout),
    })
  }

  async start(): Promise<Pairing> {
    const did = id()
    const cookie = `sdkVersion=3.8.6; deviceId=${did}`
    const { _sign, qs, callback } = await decode(
      await this.call(`${account}/pass/serviceLogin?sid=mijia&_json=true`, did, cookie),
    )
    if (!_sign || !qs || !callback) throw new SpeakerError('小米登录服务没有返回扫码参数')
    const args = new URLSearchParams({
      _sign,
      qs,
      callback,
      sid: 'mijia',
      _json: 'true',
      _qrsize: '240',
      _dc: String(Date.now()),
    })
    const qr = await decode(await this.call(`${account}/longPolling/loginUrl?${args}`, did, cookie))
    if (qr.code || !qr.lp || !qr.qr) throw new SpeakerError('未获取到小米二维码，请稍后重试')
    return {
      did,
      image: trusted(qr.qr),
      pollUrl: trusted(qr.lp),
      expires: Date.now() + 1000 * Math.min(180, Number(qr.timeout) || 120),
    }
  }

  async poll(qr: Pairing): Promise<Session | undefined> {
    const { did } = qr
    const r = await this.call(qr.pollUrl, did, '', undefined, 25000).catch((e) => {
      if (e.name !== 'TimeoutError') throw e
    })
    if (!r) return
    const grant = await decode(r)
    if (grant.code) throw new SpeakerError('扫码未获授权，请重新获取二维码')
    if (!grant.passToken || !grant.userId) return
    const uid = String(grant.userId)
    const extra =
      `userId=${uid}; deviceId=${did}; sdkVersion=3.8.6` + (grant.cUserId ? `; cUserId=${grant.cUserId}` : '')
    const primary = await this.exchange('micoapi', uid, did, `passToken=${grant.passToken}; ${extra}`)
    const session: Session = { uid, did, token: primary.token }
    // The account grant can rotate. Use it only for this exchange; never persist it.
    const cookie = `passToken=${primary.rotated || grant.passToken}; ${extra}`
    const home = await this.exchange('xiaomiio', uid, did, cookie).catch(() => undefined)
    if (home) session.miot = { token: home.token, ssecurity: home.ssecurity }
    return session
  }

  private async exchange(sid: 'micoapi' | 'xiaomiio', uid: string, did: string, cookie: string) {
    const response = await this.call(`${account}/pass/serviceLogin?sid=${sid}&_json=true`, did, cookie)
    const login = await decode(response)
    if (login.code || (login.userId != null && String(login.userId) !== uid))
      throw new SpeakerError('小米账号授权异常')
    const rotated = response.headers
      .getSetCookie()
      .find((v) => v.startsWith('passToken='))
      ?.split(';')[0]
      ?.slice(10)
    if (!login.location || !login.nonce || !login.ssecurity) throw new SpeakerError('小爱音箱授权失败，请重新扫码')
    const sign = createHash('sha1').update(`nonce=${login.nonce}&${login.ssecurity}`).digest('base64')
    let next =
      login.location +
      (login.location.includes('?') ? '&' : '?') +
      '_userIdNeedEncrypt=true&clientSign=' +
      encodeURIComponent(sign)
    for (let hop = 0; hop < 6; hop++) {
      const sts = await this.call(next, did)
      await sts.body?.cancel()
      const token = sts.headers
        .getSetCookie()
        .find((v) => v.startsWith('serviceToken='))
        ?.split(';')[0]
        ?.slice('serviceToken='.length)
      if (token && sts.status < 400) return { token, ssecurity: login.ssecurity, rotated }
      const loc = sts.headers.get('location')
      if (!loc) break
      next = new URL(loc, next).href
    }
    throw new SpeakerError('小爱音箱授权未完成，请重新扫码')
  }

  async devices(s: Session): Promise<Speaker[]> {
    const devices = await this.list(s, '')
    return devices.length ? devices : this.list(s, 'master=1&')
  }

  private async list(s: Session, variant: string): Promise<Speaker[]> {
    const res = await decode(
      await this.call(
        `${mina}/admin/v2/device_list?${variant}requestId=app_android_${id().slice(0, 24)}`,
        s.did,
        `userId=${s.uid}; serviceToken=${s.token}; channel=MI_APP_STORE`,
      ),
    )
    if (res.code !== 0 || !Array.isArray(res.data))
      throw new SpeakerError('获取设备失败，请检查小米账号授权或重新扫码')
    return res.data
      .filter((d: any) => typeof d?.deviceID === 'string' && d.deviceID)
      .map((d: any) => {
        const speaker: Speaker = {
          id: d.deviceID,
          name: String(d.alias || d.name || d.hardware || '小爱音箱'),
          hardware: String(d.hardware || ''),
          presence: String(d.presence || ''),
        }
        const miotDid = validDid(d.miotDID)
        if (miotDid) Object.defineProperty(speaker, 'miotDid', { value: miotDid, enumerable: false })
        return speaker
      })
  }

  async execute(s: Session, speaker: Speaker, text: string): Promise<void> {
    if (typeof text !== 'string' || !text.trim() || text.length > 100 || /[\x00-\x1F\x7F]/.test(text))
      throw new SpeakerError('请输入 1–100 字的单行文字指令')
    if (!s.miot?.token || !s.miot.ssecurity) throw new SpeakerError('缺少米家授权，请重新扫码')
    const body = directiveForm(speaker.hardware, speaker.miotDid || '', text.trim(), s.miot.ssecurity)
    if (!body) throw new SpeakerError('当前音箱不支持文字指令或缺少米家设备编号')
    const headers = new Headers({
      'User-Agent': `Android-7.1.1-1.0.0-ONEPLUS A3010-136-${s.did} APP/xiaomi.smarthome APPV/62830`,
      'X-Xiaomi-Protocal-Flag-Cli': 'PROTOCAL-HTTP2',
      'Content-Type': 'application/x-www-form-urlencoded',
      Cookie: `userId=${s.uid}; serviceToken=${s.miot.token}; PassportDeviceId=${s.did}`,
    })
    // Never retry an ambiguous response: the device may already have acted on the directive.
    try {
      const response = await this.request(`https://api.io.mi.com/app${actionPath}`, {
        method: 'POST',
        body,
        headers,
        redirect: 'manual',
        signal: AbortSignal.timeout(8000),
      })
      if (response.status === 401 || response.status === 403) throw new SpeakerError('米家授权已失效，请重新扫码')
      const res = await decode(response)
      if (res.code !== 0 && /auth|token/i.test(String(res.message)))
        throw new SpeakerError('米家授权已失效，请重新扫码')
      if (res.code !== 0 || res.result?.code !== 0) throw new SpeakerError('米家或音箱未确认文字指令，请检查设备状态')
    } catch (error) {
      if (error instanceof SpeakerError) throw error
      throw new SpeakerError('无法确认文字指令是否送达，请检查设备状态')
    }
  }

  async conversations(s: Session, speaker: Speaker, before = Date.now()) {
    type Answer = { type?: string; tts?: { text?: string }; text?: string }
    let records: { time: number; query: string; answers?: Answer[] }[]
    let more: boolean | undefined
    if (speaker.hardware.toUpperCase() === 'M01') {
      const data = await this.ubus(s, speaker.id, { method: 'nlp_result_get', message: {} }, 'mibrain')
      const items = JSON.parse(data?.info || '{"result":[]}').result
      records = items.map((item: any) => {
        const n = typeof item.nlp === 'string' ? JSON.parse(item.nlp) : item.nlp
        const time = Number(n?.meta?.timestamp)
        return {
          time: time < 1e11 ? time * 1000 : time,
          query: n?.response?.answer?.find((a: any) => a.intention?.query)?.intention.query,
          answers: n?.response?.answer?.map((a: any) => ({ type: a.domain, text: a.content?.to_speak })),
        }
      })
      more = false
    } else {
      const args = new URLSearchParams({
        source: 'dialogu',
        hardware: speaker.hardware,
        timestamp: String(before),
        limit: '20',
      })
      const res = await decode(
        await this.call(
          `https://userprofile.mina.mi.com/device_profile/v2/conversation?${args}`,
          s.did,
          `userId=${s.uid}; serviceToken=${s.token}; deviceId=${speaker.id}`,
        ),
      )
      if (res.code !== 0) throw new SpeakerError('读取语音记录失败，请确认授权')
      const data = res.data === '' ? { records: [] } : typeof res.data === 'string' ? JSON.parse(res.data) : res.data
      records = data?.records
      const flag = data?.hasMore ?? data?.has_more
      if (flag != null) more = flag === true || flag === 1 || flag === 'true' || flag === '1'
    }
    if (!Array.isArray(records)) throw new SpeakerError('小米未返回有效的对话列表')
    const rows = records
      .filter((r) => r && typeof r === 'object')
      .map((r) => {
        const answers = Array.isArray(r.answers) ? r.answers : []
        const time = Number(r.time)
        return {
          time: Number.isSafeInteger(time) && time > 0 ? time : 0,
          query: typeof r.query === 'string' ? r.query : '',
          replies: answers
            .map(
              (a) => a?.tts?.text || a?.text || (a?.type === 'AUDIO' ? '[音频回复]' : a?.type ? `[${a.type}]` : ''),
            )
            .filter((v): v is string => typeof v === 'string' && !!v),
        }
      })
    const times = rows.map((r) => r.time).filter((t) => t > 1 && t <= before)
    // Guard against firmware returning the same page regardless of timestamp.
    const next = times.length && (more ?? true) ? Math.min(...times) - 1 : null
    return { rows: rows.filter((r) => r.time <= before), next }
  }

  async voice(s: Session, speaker: Speaker) {
    const { rows: records } = await this.conversations(s, speaker)
    // The optional local import remains music-only; full conversations are display-only.
    return records.slice(0, 20).flatMap(({ time, query }) => {
      const title =
        typeof query === 'string' &&
        query
          .trim()
          .match(
            /^(?:小爱同学[，, ]*)?(?:请|帮我|给我)?(?:播放|放一首|我想听|来一首|点歌|听一首)\s*(?:一首)?[《「]?([^》」？！?！\n]{1,80})[》」]?[。！!]?$/u,
          )?.[1]
          ?.trim()
      if (!title || /视频|电影|电视|新闻|天气|故事|电台|小说|相声|闹钟|录音|电话|https?:|\d{7}/u.test(title))
        return []
      return [{ time: Number(time), title }]
    })
  }

  private async ubus(s: Session, deviceId: string, cmd: Command, path = 'mediaplayer') {
    const body = new URLSearchParams({
      deviceId,
      path,
      method: cmd.method,
      message: JSON.stringify(cmd.message),
      requestId: 'app_ios_' + id().slice(0, 30),
    })
    const res = await decode(
      await this.call(`${mina}/remote/ubus`, s.did, `userId=${s.uid}; serviceToken=${s.token}`, body, 6500),
    )
    if (res.code !== 0) throw new SpeakerError('指令未送达，请检查音箱是否在线或重新扫码')
    const data = typeof res.data === 'string' ? JSON.parse(res.data) : res.data
    if (data?.code != null && data.code !== 0) throw new SpeakerError('音箱拒绝指令，请检查设备或切换推流方式')
    return data
  }
  async command(s: Session, deviceId: string, cmd: Command) {
    const data = await this.ubus(s, deviceId, cmd)
    if (cmd.method !== 'player_get_play_status') return { ok: true }
    const object = (value: unknown) => {
      if (typeof value === 'string') {
        try {
          value = JSON.parse(value)
        } catch {
          return {}
        }
      }
      return value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
    }
    const integer = (value: unknown) => {
      if (typeof value === 'string' && /^\d+$/.test(value)) value = Number(value)
      return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
    }
    const info = object(data?.info ?? data)
    const status = integer(info.status)
    if (status === undefined) throw new SpeakerError('设备未返回播放状态，请确认音箱在线后重试')
    const detail = object(info.play_song_detail ?? info.playSongDetail)
    const audio = object(detail.audio_item ?? detail.audioItem)
    const meta = object(audio.item_meta ?? audio.itemMeta ?? detail.item_meta)
    const text = (...values: unknown[]) =>
      values
        .find((s): s is string => typeof s === 'string' && !!s.trim() && !/https?:\/\/|speaker-media\//i.test(s))
        ?.trim()
        .slice(0, 200)
    const volume = integer(info.volume)
    return {
      status,
      volume: volume !== undefined && volume <= 100 ? volume : null,
      position: integer(detail.position ?? info.position),
      duration: integer(detail.duration ?? info.duration),
      title: text(
        detail.title,
        detail.song_name,
        detail.songName,
        detail.name,
        detail.audio_name,
        meta.title,
        audio.title,
        info.title,
        info.song_name,
      ),
      artist: text(
        detail.artist,
        detail.artist_name,
        detail.singer,
        detail.singer_name,
        meta.artist,
        meta.singer,
        audio.artist,
        info.artist,
      ),
    }
  }
}
