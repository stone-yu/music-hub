import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import Fastify from 'fastify'

test('native speaker access requires a live web session, not an ordinary AppKey', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-speaker-auth-'))
  const key = 'fixture-appkey'
  const login = { username: 'fixture-admin', password: 'fixture-password' }
  Object.assign(process.env, {
    DATA_DIR: dir,
    CONFIG_DIR: dir,
    CONFIG_PATH: '',
    RO_CONFIG: '',
    RO_DB_DIR: join(dir, 'db'),
    RO_VOLUMES_FILE: '',
    LOGIN_PASSWORD: login.password,
    RO_AUTH_APIKEY: key,
    RO_LOG_LEVEL: 'silent',
  })
  const { config } = await import('../src/core/config.js')
  const { authRoutes, registerAuthGuard } = await import('../src/routes/auth.js')
  const { xiaoaiRoutes } = await import('../src/routes/xiaoai.js')
  Object.assign(config.auth, { enabled: true, apiKey: key, webLogin: login })
  writeFileSync(
    join(dir, 'xiaoai.json'),
    JSON.stringify({
      base: 'http://fixture.invalid',
      session: { uid: 'fixture-user', did: 'fixture-id', token: 'fixture-token' },
    }),
  )
  const app = Fastify()
  t.after(() => app.close())
  registerAuthGuard(app)
  await app.register(authRoutes)
  let calls = 0
  await app.register(xiaoaiRoutes, {
    dir,
    mina: {
      start: async () => {
        throw Error('no pairing')
      },
      poll: async () => {
        throw Error('no pairing')
      },
      devices: async () => {
        calls++
        return [{ id: 'abc', hardware: 'LX05', presence: 'online', name: 'fixture-speaker', miotDid: '123456' }]
      },
      command: async () => {
        calls++
        return { status: 1, volume: 0 }
      },
      conversations: async () => {
        calls++
        return { rows: [{ time: 100, query: 'fixture-query', replies: ['fixture-reply'], audio: false }], next: null }
      },
    },
  })
  const base = '/api/v1/xiaoai'
  const loginUrl = '/api/v1/auth/login'
  const marker = { 'x-musichub-speaker': '1' }
  const request = (path: string, headers: Record<string, string>, payload?: object) =>
    app.inject({ method: payload ? 'POST' : 'GET', url: base + path, headers, payload })
  const control = { device: 'abc', action: 'status' }
  const preference = { device: 'abc', enabled: false, priority: 'local' }
  const endpoints: [string, object?][] = [
    [''],
    ['/devices'],
    ['/history'],
    ['/history/abc'],
    ['/conversations', { device: 'abc' }],
    ['/control', control],
    ['/control', { ...control, action: 'stop' }],
    ['/takeover', preference],
    ['/history/clear', {}],
    ['/unlink', {}],
    ['/address', { base: 'http://other.invalid' }],
  ]
  const denied = async (headers: Record<string, string>, expected: number) => {
    const before = calls
    for (const [path, body] of endpoints) {
      const response = await request(path, { ...marker, ...headers }, body)
      assert.equal(response.statusCode, expected, path)
      assert.doesNotMatch(response.body, /fixture-/)
    }
    assert.equal(calls, before)
  }
  await denied({}, 401)
  const apiKey = { 'x-api-key': key }
  assert.equal((await app.inject({ url: '/api/v1/auth/status', headers: apiKey })).json().authenticated, true)
  await denied(apiKey, 403)
  await denied({ authorization: `Bearer ${key}` }, 403)
  const failed = await app.inject({ method: 'POST', url: loginUrl, payload: { ...login, password: key } })
  assert.equal(failed.statusCode, 401)
  assert.equal(failed.headers['set-cookie'], undefined)
  const signedIn = await app.inject({ method: 'POST', url: loginUrl, payload: login })
  assert.equal(signedIn.statusCode, 200)
  const cookie = String(signedIn.headers['set-cookie']).split(';')[0]!
  assert.match(cookie, /^ro_sess=[a-f0-9]{64}$/)
  const headers = { cookie, ...marker }
  assert.deepEqual((await request('', headers)).json(), { linked: true, base: 'http://fixture.invalid' })
  const devices = await request('/devices', headers)
  assert.equal(devices.json().devices[0].id, 'abc')
  assert.doesNotMatch(devices.body, /fixture-token|123456/)
  for (const [path, body] of endpoints)
    if (body) assert.equal((await request(path, { cookie }, body)).statusCode, 403)
  assert.equal(calls, 1)
  const conversations = await request('/conversations', headers, { device: 'abc' })
  assert.equal(conversations.headers['cache-control'], 'no-store')
  assert.equal(conversations.json().rows[0].query, 'fixture-query')
  assert.equal((await request('/control', headers, control)).json().volume, 0)
  assert.equal((await request('/takeover', headers, preference)).json().enabled, false)
  assert.equal((await request('/history', headers)).json().total, 0)
  config.auth.enabled = false
  await denied(headers, 403)
  await denied(apiKey, 403)
  config.auth.enabled = true
  assert.equal(
    (await app.inject({ method: 'POST', url: '/api/v1/auth/logout', headers: { cookie } })).statusCode,
    200,
  )
  await denied(headers, 401)
  await denied({ ...headers, ...apiKey }, 403)
})
