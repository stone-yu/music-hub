import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import Fastify from 'fastify'

test('speaker access requires a live web session or a scoped, explicitly approved AppKey', async (t) => {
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
    RO_AUTH_APIKEY: '',
    RO_LOG_LEVEL: 'silent',
  })
  const { config, patchConfig, loadConfig } = await import('../src/core/config.js')
  const { settingsRoutes } = await import('../src/routes/settings.js')
  const { authRoutes, registerAuthGuard } = await import('../src/routes/auth.js')
  const { xiaoaiRoutes } = await import('../src/routes/xiaoai.js')
  patchConfig({ auth: { enabled: true, apiKey: key, webLogin: login } })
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
  await app.register(settingsRoutes)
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
  const settings = '/api/v1/settings'
  const manage = settings + '/apikey'
  const grant = (headers: Record<string, string>, speakerEnabled: unknown) =>
    app.inject({ method: 'POST', url: manage + '/speaker', headers, payload: { speakerEnabled } })
  const readAuth = async () => (await app.inject({ url: settings, headers })).json().auth
  assert.deepEqual(await readAuth(), { apiKeySet: true, speakerEnabled: false })
  assert.equal((await grant(apiKey, true)).statusCode, 403)
  assert.equal((await grant({ cookie }, true)).statusCode, 403)
  assert.equal((await grant(headers, 'true')).statusCode, 400)
  assert.equal((await app.inject({ method: 'PATCH', url: settings, headers: apiKey, payload: { auth: { speakerKeyHash: 'x' } } })).statusCode, 400)
  const revealed = await app.inject({ url: manage, headers })
  assert.equal(revealed.statusCode, 200)
  assert.equal(revealed.headers['cache-control'], 'no-store')
  assert.equal(revealed.json().apiKey, key)
  assert.equal((await app.inject({ url: manage, headers: apiKey })).statusCode, 403)
  assert.doesNotMatch((await app.inject({ url: settings, headers })).body, new RegExp(key))
  assert.equal((await request('', apiKey)).json().code, 'speaker_not_authorized')
  assert.deepEqual((await grant(headers, true)).json(), { ok: true, speakerEnabled: true })
  assert.deepEqual(await readAuth(), { apiKeySet: true, speakerEnabled: true })
  assert.ok(loadConfig().auth.speakerKeyHash)
  const client = { ...marker, ...apiKey }
  assert.equal((await grant(client, false)).statusCode, 403)
  assert.equal((await app.inject({ method: 'POST', url: manage + '/generate', headers: client })).statusCode, 403)
  assert.equal((await app.inject({ method: 'DELETE', url: manage, headers: client })).statusCode, 403)
  for (const [path, body] of endpoints.slice(0, 8)) {
    if (body) assert.equal((await request(path, apiKey, body)).statusCode, 403)
    assert.equal((await request(path, client, body)).statusCode, path === '/history/abc' ? 404 : 200, path)
  }
  for (const path of ['/history/clear', '/address', '/qr', '/poll', '/unlink', '/voice/import'])
    assert.equal((await request(path, client, {})).statusCode, 403, path)
  assert.equal((await grant(headers, false)).json().speakerEnabled, false)
  await denied(apiKey, 403)
  assert.equal((await grant(headers, true)).statusCode, 200)
  config.auth.enabled = false
  assert.equal((await grant(headers, true)).statusCode, 403)
  await denied(headers, 403)
  await denied(apiKey, 403)
  config.auth.enabled = true
  const next = (await app.inject({ method: 'POST', url: manage + '/generate', headers })).json()
  assert.equal(next.speakerEnabled, false)
  assert.equal((await request('', apiKey)).statusCode, 401)
  await denied({ 'x-api-key': next.apiKey }, 403)
  assert.equal((await grant(headers, true)).statusCode, 200)
  assert.equal((await app.inject({ method: 'DELETE', url: manage, headers })).statusCode, 200)
  assert.deepEqual(await readAuth(), { apiKeySet: false, speakerEnabled: false })
  assert.equal((await app.inject({ url: manage, headers })).statusCode, 404)
  assert.equal((await grant(headers, true)).statusCode, 400)
  patchConfig({ auth: { apiKey: key } })
  assert.equal(
    (await app.inject({ method: 'POST', url: '/api/v1/auth/logout', headers: { cookie } })).statusCode,
    200,
  )
  await denied(headers, 401)
  await denied({ ...headers, ...apiKey }, 403)
})
