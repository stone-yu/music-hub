/**
 * 设置路由
 *   GET  /api/v1/settings              返回可编辑配置（脱敏）
 *   PATCH /api/v1/settings             局部更新配置（下载/告警/冒烟）
 *   POST /api/v1/settings/notify/test  测试告警推送
 *
 * 安全：通用设置视图不回传 apiKey / webLogin.password 明文，只回传是否已设置；
 * 已生成 APPKEY 的重新复制走单独的网页会话接口。
 */
import crypto from 'node:crypto'
import path from 'node:path'
import type { FastifyInstance } from 'fastify'
import { config, patchConfig, MUSIC_DIR, resolveMusicSubdirectory, DataPathError, type LibraryMapping, type ScrapeTarget } from '../core/config.js'
import { canManageKey, canViewApiRecords, hasWebSession } from './auth.js'
import { speakerEnabled, speakerKeyHash } from '../core/auth/index.js'
import { notify } from '../core/notify/index.js'
import { downloadQueue } from '../core/download/queue.js'
import { rescheduleSmoke } from '../core/smoke/scheduler.js'
import { library } from '../core/library/cache.js'

const QUALITIES = ['flac24bit', 'flac', '320k', '128k']

/** 脱敏后的配置视图（不含密钥明文） */
function safeView(absolutePaths = false) {
  const displayPath = (directory: string) => !directory || absolutePaths ? directory : path.relative(MUSIC_DIR, directory)
  return {
    ...(absolutePaths ? { musicRoot: MUSIC_DIR, dataRoot: MUSIC_DIR } : {}),
    auth: {
      // 通用视图只回传是否已设置；明文由生成响应和独立的网页复制接口提供。
      apiKeySet: !!config.auth.apiKey,
      speakerEnabled: speakerEnabled(),
    },
    download: {
      dir: displayPath(config.download.dir),
      concurrency: config.download.concurrency,
      defaultQuality: config.download.defaultQuality,
      nameTemplate: config.download.nameTemplate,
      embedCover: config.download.embedCover,
      embedLyric: config.download.embedLyric,
      coverSize: config.download.coverSize,
    },
    smokeTest: {
      enabled: config.smokeTest.enabled,
      cron: config.smokeTest.cron,
      keyword: config.smokeTest.keyword,
      checkLyric: config.smokeTest.checkLyric,
      checkPic: config.smokeTest.checkPic,
      alertThreshold: config.smokeTest.alertThreshold,
      alert: {
        bark: {
          enabled: config.smokeTest.alert.bark.enabled,
          serverUrl: config.smokeTest.alert.bark.serverUrl,
          deviceKeySet: !!config.smokeTest.alert.bark.deviceKey,
        },
        serverChan: {
          enabled: config.smokeTest.alert.serverChan.enabled,
          sendKeySet: !!config.smokeTest.alert.serverChan.sendKey,
        },
      },
    },
    scrape: {
      enabled: config.scrape.enabled,
      autoOnDownload: config.scrape.autoOnDownload,
      targetDir: displayPath(config.scrape.targetDir),
      targetDirs: (config.scrape.targetDirs ?? []).map(({ id, name, dir }) => ({ id, name, dir: displayPath(dir) })),
      defaultTargetId: config.scrape.defaultTargetId ?? '',
      libraryRemoteDir: config.scrape.libraryRemoteDir,
      libraryLocalDir: displayPath(config.scrape.libraryLocalDir),
      libraryMappings: (config.scrape.libraryMappings ?? (config.scrape.libraryRemoteDir && config.scrape.libraryLocalDir
        ? [{ remoteDir: config.scrape.libraryRemoteDir, localDir: config.scrape.libraryLocalDir }]
        : [])).map(({ remoteDir, localDir }) => ({ remoteDir, localDir: displayPath(localDir) })),
    },
  }
}

interface SettingsPatch {
  download?: Partial<{
    dir: string
    concurrency: number
    defaultQuality: string
    nameTemplate: string
    embedCover: boolean
    embedLyric: boolean
    coverSize: number
  }>
  smokeTest?: {
    enabled?: boolean
    cron?: string
    keyword?: string
    checkLyric?: boolean
    checkPic?: boolean
    alertThreshold?: number
    alert?: {
      bark?: { enabled?: boolean; serverUrl?: string; deviceKey?: string }
      serverChan?: { enabled?: boolean; sendKey?: string }
    }
  }
  scrape?: {
    enabled?: boolean
    autoOnDownload?: boolean
    targetDir?: string
    targetDirs?: ScrapeTarget[]
    defaultTargetId?: string
    libraryRemoteDir?: string
    libraryLocalDir?: string
    libraryMappings?: LibraryMapping[]
  }
}

type PatchShape = { [key: string]: PatchShape | readonly [PatchShape] | 'string' | 'number' | 'boolean' }
const patchShape: PatchShape = {
  download: { dir: 'string', concurrency: 'number', defaultQuality: 'string', nameTemplate: 'string', embedCover: 'boolean', embedLyric: 'boolean', coverSize: 'number' },
  scrape: {
    enabled: 'boolean', autoOnDownload: 'boolean', targetDir: 'string',
    targetDirs: [{ id: 'string', name: 'string', dir: 'string' }], defaultTargetId: 'string',
    libraryRemoteDir: 'string', libraryLocalDir: 'string', libraryMappings: [{ remoteDir: 'string', localDir: 'string' }],
  },
  smokeTest: {
    enabled: 'boolean', cron: 'string', keyword: 'string', checkLyric: 'boolean', checkPic: 'boolean', alertThreshold: 'number',
    alert: { bark: { enabled: 'boolean', serverUrl: 'string', deviceKey: 'string' }, serverChan: { enabled: 'boolean', sendKey: 'string' } },
  },
}
export function validSettingsPatch(value: unknown, shape = patchShape): boolean {
  return !!value && typeof value === 'object' && !Array.isArray(value) && Object.entries(value).every(([key, item]) => {
    if (!Object.hasOwn(shape, key)) return false
    const rule = shape[key]!
    if (typeof rule === 'string') return typeof item === rule
    if (Array.isArray(rule)) return Array.isArray(item) && item.length <= 100 && item.every(row =>
      validSettingsPatch(row, rule[0]) && Object.keys(rule[0]).every(field => Object.hasOwn(row, field)))
    return validSettingsPatch(item, rule as PatchShape)
  })
}

export async function settingsRoutes(app: FastifyInstance): Promise<void> {
  app.get<{ Querystring: { pathFormat?: string } }>('/api/v1/settings', async (req, reply) => {
    if (req.query.pathFormat !== 'absolute') return safeView()
    reply.header('Cache-Control', 'no-store')
    if (!canViewApiRecords(req)) return reply.code(403).send({ error: '请在网页登录后查看完整目录路径' })
    return safeView(true)
  })

  app.patch<{ Body: SettingsPatch }>('/api/v1/settings', async (req, reply) => {
    const body = req.body
    if (!validSettingsPatch(body)) return reply.code(400).send({ error: '设置包含不支持的字段或值类型' })
    const paths = [body.download?.dir, body.scrape?.targetDir, body.scrape?.targetDirs, body.scrape?.defaultTargetId,
      body.scrape?.libraryRemoteDir, body.scrape?.libraryLocalDir, body.scrape?.libraryMappings]
    if (paths.some(p => p != null) && !canViewApiRecords(req)) {
      return reply.code(403).send({ error: '请在网页登录后修改目录设置' })
    }
    const remoteDir = body.scrape?.libraryRemoteDir?.trim()
    if (remoteDir != null && (remoteDir.length > 1024 || /[\x00-\x1f\\]/.test(remoteDir) || remoteDir.split('/').includes('..'))) {
      return reply.code(400).send({ error: '请输入有效的 Navidrome 曲库路径前缀' })
    }
    if (body.scrape && remoteDir != null) body.scrape.libraryRemoteDir = remoteDir
    // 校验若干关键字段
    if (body.download?.concurrency != null) {
      const c = Number(body.download.concurrency)
      if (!Number.isInteger(c) || c < 1 || c > 10) return reply.code(400).send({ error: 'concurrency 需为 1-10 的整数' })
    }
    if (body.download?.defaultQuality != null && !QUALITIES.includes(body.download.defaultQuality)) {
      return reply.code(400).send({ error: 'invalid defaultQuality', valid: QUALITIES })
    }
    if (body.download?.coverSize != null) {
      const s = Number(body.download.coverSize)
      if (!Number.isInteger(s) || s < 100 || s > 1000) return reply.code(400).send({ error: 'coverSize 需为 100-1000 的整数' })
    }
    // 空字符串的密钥字段视为「不修改」，避免脱敏视图回传后被清空
    if (body.smokeTest?.alert?.bark && body.smokeTest.alert.bark.deviceKey === '') delete body.smokeTest.alert.bark.deviceKey
    if (body.smokeTest?.alert?.serverChan && body.smokeTest.alert.serverChan.sendKey === '') delete body.smokeTest.alert.serverChan.sendKey

    try {
      if (body.download?.dir !== undefined) body.download.dir = await resolveMusicSubdirectory(body.download.dir)
      if (body.scrape?.targetDir !== undefined) body.scrape.targetDir = await resolveMusicSubdirectory(body.scrape.targetDir)
      if (body.scrape?.libraryLocalDir !== undefined) body.scrape.libraryLocalDir = await resolveMusicSubdirectory(body.scrape.libraryLocalDir)
      if (body.scrape?.targetDirs !== undefined) {
        body.scrape.targetDirs = await Promise.all(body.scrape.targetDirs.map(async ({ id, name, dir }) => ({ id, name, dir: await resolveMusicSubdirectory(dir) })))
      }
      if (body.scrape?.libraryMappings !== undefined) {
        body.scrape.libraryMappings = await Promise.all(body.scrape.libraryMappings.map(async ({ remoteDir, localDir }) => ({ remoteDir, localDir: await resolveMusicSubdirectory(localDir) })))
      }
      patchConfig(body as Parameters<typeof patchConfig>[0])
    } catch (err) {
      if (err instanceof DataPathError) return reply.code(400).send({ error: err.message })
      req.log.error({ code: (err as NodeJS.ErrnoException)?.code }, 'cannot save settings')
      return reply.code(500).send({ error: '无法保存配置，请检查配置目录的写入权限' })
    }
    if (body.scrape?.libraryMappings !== undefined || body.scrape?.libraryLocalDir !== undefined
      || body.scrape?.libraryRemoteDir !== undefined) library.mappingsChanged()
    // 并发变化即时生效
    if (body.download?.concurrency != null) downloadQueue.setConcurrency(config.download.concurrency)
    if (body.download?.dir !== undefined && config.download.dir) downloadQueue.resumePending()
    if (body.smokeTest?.cron != null || body.smokeTest?.enabled != null) rescheduleSmoke()
    return safeView()
  })

  // 随机生成一个新的 API Key：存盘并「仅此一次」在响应里返回明文。
  // 通用 GET /settings 仍只回传 apiKeySet；已生成密钥仅通过下方需网页会话的专用接口读取，用于重新复制。
  app.post('/api/v1/settings/apikey/generate', async (req, reply) => {
    reply.header('Cache-Control', 'no-store')
    if (!canManageKey(req)) return reply.code(403).send({ error: '请在网页登录后管理 APPKEY' })
    if (process.env.RO_AUTH_APIKEY) return reply.code(409).send({ error: '请在环境变量中更换 APPKEY' })
    // 32 字节 → 43 位 base64url，足够强；前缀 ro_ 方便识别
    const key = 'ro_' + crypto.randomBytes(32).toString('base64url')
    patchConfig({ auth: { apiKey: key } })
    // 明文只在这里出现一次；提醒前端立即展示并让用户保存
    return { apiKey: key, once: true, speakerEnabled: false }
  })

  // 供已登录的网页重新复制当前 APPKEY。API Key 本身不能调用此接口，
  // 通用设置接口也不回传明文，避免把密钥扩散到无关响应或日志。
  app.get('/api/v1/settings/apikey', async (req, reply) => {
    reply.header('Cache-Control', 'no-store')
    if (!canManageKey(req)) return reply.code(403).send({ error: '请在网页登录后管理 APPKEY' })
    if (!config.auth.apiKey) return reply.code(404).send({ error: '尚未生成 APPKEY' })
    return { apiKey: config.auth.apiKey }
  })

  app.post<{ Body: { speakerEnabled?: boolean } }>('/api/v1/settings/apikey/speaker', { bodyLimit: 256 }, async (req, reply) => {
    reply.header('Cache-Control', 'no-store')
    if (!hasWebSession(req) || req.headers['x-musichub-speaker'] !== '1')
      return reply.code(403).send({ error: '请在网页登录后管理音箱权限' })
    const enabled = req.body?.speakerEnabled
    if (typeof enabled !== 'boolean' || Object.keys(req.body).length !== 1)
      return reply.code(400).send({ error: '请指定是否开启音箱权限' })
    if (enabled && !config.auth.apiKey) return reply.code(400).send({ error: '请先设置 APPKEY' })
    patchConfig({ auth: { speakerKeyHash: enabled ? speakerKeyHash() : '' } })
    return { ok: true, speakerEnabled: speakerEnabled() }
  })

  // 撤销 / 清除当前 API Key
  app.delete('/api/v1/settings/apikey', async (req, reply) => {
    if (!canManageKey(req)) return reply.code(403).send({ error: '请在网页登录后管理 APPKEY' })
    if (process.env.RO_AUTH_APIKEY) return reply.code(409).send({ error: '请在环境变量中清除 APPKEY' })
    patchConfig({ auth: { apiKey: '' } })
    return { ok: true, apiKeySet: false, speakerEnabled: false }
  })

  app.post<{ Body: { title?: string; body?: string } }>('/api/v1/settings/notify/test', async (req) => {
    const title = req.body?.title || 'Ro 测试通知'
    const body = req.body?.body || `这是一条来自 Ro 的测试推送 (${new Date().toLocaleString('zh-CN')})`
    const results = await notify(title, body)
    return { results }
  })
}
