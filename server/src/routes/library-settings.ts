import type { FastifyInstance } from 'fastify'
import { config, patchConfig } from '../core/config.js'
import { library } from '../core/library/cache.js'
import { activateNavidromeConnection, NavidromeClient, navidromeClient, normalizeNavidromeUrl, type NavidromeConnection } from '../core/navidrome/client.js'
import { canViewApiRecords as canUseBrowserSession } from './auth.js'

const SETTINGS_PATH = '/api/v1/library/settings'
const fields = ['url', 'user', 'password'] as const
const limits = { url: 2048, user: 256, password: 1024 }

function safeView() {
  const { url, user, password } = config.navidrome
  return {
    url: normalizeNavidromeUrl(url) ?? '',
    user,
    urlSet: !!url,
    userSet: !!user,
    passwordSet: !!password,
  }
}

function parseCandidate(body: unknown): { candidate: NavidromeConnection; patch: Partial<NavidromeConnection> } | { error: string } {
  if (body === undefined) body = {}
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return { error: '无效的连接配置' }
  const patch: Partial<NavidromeConnection> = {}
  for (const [key, raw] of Object.entries(body)) {
    if (!fields.includes(key as (typeof fields)[number])) return { error: '未知的连接配置字段' }
    const field = key as (typeof fields)[number]
    if (typeof raw !== 'string' || raw.length > limits[field]) return { error: '无效的连接配置字段' }
    const value = field === 'password' ? raw : raw.trim()
    if (value) patch[field] = value
  }
  const { url, user, password } = { ...config.navidrome, ...patch }
  const normalizedUrl = normalizeNavidromeUrl(url)
  if (!normalizedUrl) return { error: '请输入有效的 HTTP(S) Navidrome 地址，不含账号、查询参数或片段' }
  if (!user || !password) return { error: '请输入 Navidrome 账号和密码' }
  if (patch.url) patch.url = normalizedUrl
  return { candidate: { url: normalizedUrl, user, password }, patch }
}

export async function librarySettingsRoutes(app: FastifyInstance): Promise<void> {
  // Connection settings are for the existing browser session, not API-key clients.
  app.addHook('onRequest', async (req, reply) => {
    reply.header('Cache-Control', 'no-store')
    if (!canUseBrowserSession(req)) return reply.code(403).send({ error: '请使用网页会话管理曲库连接' })
  })

  app.get(SETTINGS_PATH, async () => safeView())

  app.post(`${SETTINGS_PATH}/test`, async (req, reply) => {
    const parsed = parseCandidate(req.body)
    if ('error' in parsed) return reply.code(400).send(parsed)
    if (!await new NavidromeClient(parsed.candidate).ping()) {
      return reply.code(502).send({ error: '无法连接 Navidrome，请检查地址、账号和密码' })
    }
    return { ok: true }
  })

  app.patch(SETTINGS_PATH, async (req, reply) => {
    const current = navidromeClient
    const parsed = parseCandidate(req.body)
    if ('error' in parsed) return reply.code(400).send(parsed)
    if (!await new NavidromeClient(parsed.candidate).ping()) {
      return reply.code(502).send({ error: '无法连接 Navidrome，请检查地址、账号和密码' })
    }
    // A concurrent save can change a retained value while this candidate is being tested.
    if (navidromeClient !== current) return reply.code(409).send({ error: '连接配置已变更，请重试' })
    if (Object.keys(parsed.patch).length === 0) return safeView()
    try {
      // Keep omitted env-backed fields as fallbacks, not persisted YAML values.
      patchConfig({ navidrome: parsed.patch })
    } catch {
      req.log.error('[library settings] failed to save Navidrome settings')
      return reply.code(500).send({ error: '无法保存 Navidrome 连接配置' })
    }
    if (activateNavidromeConnection(config.navidrome)) library.connectionChanged()
    return safeView()
  })
}
