import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import Fastify from 'fastify'

test('client lyrics requires AppKey and rejects malformed bodies without network access', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-client-lyrics-'))
  const key = 'fixture-appkey'
  Object.assign(process.env, {
    DATA_DIR: dir,
    CONFIG_DIR: dir,
    CONFIG_PATH: '',
    RO_CONFIG: '',
    RO_DB_DIR: join(dir, 'db'),
    RO_VOLUMES_FILE: '',
    RO_AUTH_APIKEY: key,
    RO_LOG_LEVEL: 'silent',
  })
  const { config } = await import('../src/core/config.js')
  const { authRoutes, registerAuthGuard } = await import('../src/routes/auth.js')
  const { createSession } = await import('../src/core/auth/index.js')
  const { clientRoutes } = await import('../src/routes/client.js')
  Object.assign(config.auth, { enabled: true, apiKey: key })
  const app = Fastify()
  t.after(() => app.close())
  registerAuthGuard(app)
  await app.register(authRoutes)
  await app.register(clientRoutes)
  const payload = { platform: 'wy', musicInfo: { songmid: 'invalid', lrcUrl: 'https://attacker.invalid/lyric' } }
  assert.equal((await app.inject({ method: 'POST', url: '/api/v1/client/lyrics', payload })).statusCode, 401)
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: '/api/v1/client/lyrics',
        headers: { cookie: `ro_sess=${createSession()}` },
        payload,
      })
    ).statusCode,
    401,
  )
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: '/api/v1/client/lyrics',
        headers: { authorization: `Bearer ${key}` },
        payload,
      })
    ).statusCode,
    200,
  )
  const result = await app.inject({
    method: 'POST',
    url: '/api/v1/client/lyrics',
    headers: { 'x-api-key': key },
    payload,
  })
  assert.equal(result.statusCode, 200)
  assert.deepEqual(result.json(), { lyric: null })
  assert.equal(result.headers['cache-control'], 'no-store')
})
