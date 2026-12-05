import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { test } from 'node:test'
import Fastify from 'fastify'
import YAML from 'yaml'
import type needle from 'needle'
import type { NavidromeSong } from '../src/core/navidrome/client.js'

const endpoint = '/api/v1/library/settings'
const oldUrl = 'http://initial.test:4533/music'
const newUrl = 'http://replacement.test:4533/navidrome'
const oldPassword = 'sample env password'
const newPassword = 'sample replacement password'

function song(id: string): NavidromeSong {
  return { id, title: `Song ${id}`, artist: 'Artist', album: 'Album' }
}

function deferred<T>() {
  let resolve!: (x: T) => void
  const promise = new Promise<T>(r => { resolve = r })
  return { promise, resolve }
}

test('library settings validate live candidates and isolate connection changes', { timeout: 5_000 }, async t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ro-library-settings-'))
  const configPath = path.join(temp, 'config.yaml')
  const cachePath = path.join(temp, 'data', 'library_cache.json')
  const env = {
    CONFIG_PATH: configPath,
    DATA_DIR: path.dirname(cachePath),
    NAVIDROME_URL: oldUrl,
    NAVIDROME_USER: 'env account',
    NAVIDROME_PASS: oldPassword,
    RO_AUTH_APIKEY: 'api-test-key',
    LOGIN_PASSWORD: 'sample login password',
    RO_LOG_LEVEL: 'silent',
  }
  const original = new Map(Object.keys(env).map(key => [key, process.env[key]]))
  Object.assign(process.env, env)
  const app = Fastify()
  t.after(async () => {
    await app.close()
    for (const [key, value] of original) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    fs.rmSync(temp, { recursive: true, force: true })
  })
  fs.writeFileSync(configPath, JSON.stringify({
    server: {}, auth: { enabled: true, webLogin: { username: 'browser' } },
    download: { dir: '' }, sources: { dir: '' }, log: {},
    navidrome: { url: '', user: '', password: '', musicDir: '' },
    scrape: { targetDir: '', libraryLocalDir: '' },
  }))

  const clientModule = await import('../src/core/navidrome/client.js')
  const { config, loadConfig } = await import('../src/core/config.js')
  const { library } = await import('../src/core/library/cache.js')
  const { authRoutes, registerAuthGuard } = await import('../src/routes/auth.js')
  const { librarySettingsRoutes } = await import('../src/routes/library-settings.js')
  const { NavidromeClient, normalizeNavidromeUrl } = clientModule
  registerAuthGuard(app)
  await app.register(authRoutes)
  await app.register(librarySettingsRoutes)

  const initialClient = clientModule.navidromeClient
  const heldPingStarted = deferred<void>()
  const heldPing = deferred<boolean>()
  const pings: URL[] = []
  t.mock.method(NavidromeClient.prototype, 'ping', async function (this: InstanceType<typeof NavidromeClient>) {
    const upstream = new URL(this.streamUrl('probe'))
    pings.push(upstream)
    if (upstream.hostname === 'hold.test') {
      heldPingStarted.resolve()
      return await heldPing.promise
    }
    return upstream.hostname !== 'invalid.test'
  })
  const refreshes: { source: string; complete: (songs: NavidromeSong[]) => void; signal?: AbortSignal }[] = []
  t.mock.method(NavidromeClient.prototype, 'getAllSongs', function (this: InstanceType<typeof NavidromeClient>, _report: unknown, signal?: AbortSignal) {
    const pending = deferred<NavidromeSong[]>()
    refreshes.push({ source: this.librarySourceKey, complete: pending.resolve, signal })
    return pending.promise
  })

  assert.equal((await app.inject({ url: endpoint })).statusCode, 401)
  assert.equal((await app.inject({ url: endpoint, headers: { 'x-api-key': env.RO_AUTH_APIKEY } })).statusCode, 403)
  assert.equal((await app.inject({ method: 'PATCH', url: endpoint, payload: { password: newPassword }, headers: { 'x-api-key': env.RO_AUTH_APIKEY } })).statusCode, 403)
  const login = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { username: 'browser', password: env.LOGIN_PASSWORD } })
  assert.equal(login.statusCode, 200)
  assert.equal(typeof login.headers['set-cookie'], 'string')
  const headers = { cookie: (login.headers['set-cookie'] as string).split(';')[0] }
  const view = await app.inject({ url: endpoint, headers })
  assert.equal(view.headers['cache-control'], 'no-store')
  assert.deepEqual(view.json(), { url: oldUrl, user: 'env account', urlSet: true, userSet: true, passwordSet: true })

  const blocked = await app.inject({ method: 'POST', url: `${endpoint}/test`, headers, payload: { url: 'http:////user:secret@invalid.test' } })
  assert.equal(blocked.statusCode, 400)
  assert.doesNotMatch(blocked.body, /secret/)
  assert.equal(pings.length, 0)
  for (const invalid of ['file:///var/test', 'http://example.test/#', 'http://example.test/?token=secret', 'http://example.test/\\body']) {
    assert.equal(normalizeNavidromeUrl(invalid), null)
  }

  const configBefore = fs.readFileSync(configPath, 'utf8')
  const candidateTest = await app.inject({ method: 'POST', url: `${endpoint}/test`, headers, payload: { url: newUrl + '/', user: '', password: '' } })
  assert.deepEqual(candidateTest.json(), { ok: true })
  assert.equal(clientModule.navidromeClient, initialClient)
  assert.equal(fs.readFileSync(configPath, 'utf8'), configBefore)
  const ping = pings.at(-1)!
  assert.equal(ping.origin + ping.pathname, `${newUrl}/rest/stream`)
  assert.equal(ping.searchParams.get('u'), 'env account')
  assert.equal(ping.searchParams.get('t'), crypto.createHash('md5').update(oldPassword + ping.searchParams.get('s')).digest('hex'))
  const failed = await app.inject({ method: 'PATCH', url: endpoint, headers, payload: { url: 'http://invalid.test', password: newPassword } })
  assert.equal(failed.statusCode, 502)
  assert.doesNotMatch(failed.body, /invalid\.test|sample replacement password/)
  assert.equal(fs.readFileSync(configPath, 'utf8'), configBefore)
  assert.equal(clientModule.navidromeClient, initialClient)

  // During startup a foreign/legacy snapshot must not leak while a real refresh is pending.
  fs.mkdirSync(path.dirname(cachePath))
  fs.writeFileSync(cachePath, JSON.stringify({ songs: [song('foreign')], last_update: Date.now() }))
  library.init()
  assert.deepEqual(library.getSongs(), [])
  refreshes[0].complete([song('old')])
  await setImmediate()
  assert.equal(library.getSongs()[0]?.id, 'old')
  assert.equal(JSON.parse(fs.readFileSync(cachePath, 'utf8')).source_key, initialClient.librarySourceKey)
  library.refresh()
  const outstandingOldRefresh = refreshes[1]

  const saved = await app.inject({ method: 'PATCH', url: endpoint, headers, payload: { url: newUrl, user: '', password: newPassword } })
  assert.equal(saved.statusCode, 200)
  assert.deepEqual(saved.json(), { url: newUrl, user: 'env account', urlSet: true, userSet: true, passwordSet: true })
  assert.notEqual(clientModule.navidromeClient, initialClient)
  assert.equal(loadConfig().navidrome.url, newUrl)
  assert.equal(loadConfig().navidrome.password, newPassword)
  assert.equal(loadConfig().navidrome.user, 'env account')
  assert.equal(YAML.parse(fs.readFileSync(configPath, 'utf8')).navidrome.user, '')
  assert.equal(outstandingOldRefresh.signal?.aborted, true)
  assert.equal(fs.existsSync(cachePath), false)
  assert.deepEqual(library.getSongs(), [])
  outstandingOldRefresh.complete([song('old late arrival')])
  await setImmediate()
  assert.deepEqual(library.getSongs(), [])
  assert.equal(library.getStatus().loading, true)
  refreshes[2].complete([song('new')])
  await setImmediate()
  assert.equal(library.getSongs()[0]?.id, 'new')
  const cache = JSON.parse(fs.readFileSync(cachePath, 'utf8'))
  assert.equal(cache.source_key, clientModule.navidromeClient.librarySourceKey)
  assert.equal(cache.songs[0].id, 'new')

  const pendingSave = app.inject({ method: 'PATCH', url: endpoint, headers, payload: { url: 'http://hold.test' } })
  await heldPingStarted.promise
  const winner = await app.inject({ method: 'PATCH', url: endpoint, headers, payload: { user: 'new account' } })
  assert.equal(winner.statusCode, 200)
  heldPing.resolve(true)
  assert.equal((await pendingSave).statusCode, 409)
  assert.equal(loadConfig().navidrome.user, 'new account')
  assert.equal(loadConfig().navidrome.url, newUrl)
  refreshes[3].complete([])
  await setImmediate()

  const previousClient = clientModule.navidromeClient
  const originalRename = fs.renameSync
  t.mock.method(fs, 'renameSync', (from: string, to: string) => {
    if (to === configPath) throw new Error('sample filesystem failure')
    originalRename(from, to)
  })
  const writeFailure = await app.inject({ method: 'PATCH', url: endpoint, headers, payload: { user: 'do not persist' } })
  assert.equal(writeFailure.statusCode, 500)
  assert.doesNotMatch(writeFailure.body, /sample filesystem failure/)
  assert.equal(clientModule.navidromeClient, previousClient)
  assert.equal(config.navidrome.user, 'new account')
  assert.equal(loadConfig().navidrome.user, 'new account')

  // Exercise getSong's actual protocol mapping with a transport mock, no listening socket.
  let statusCode = 200
  let returnedId = 'a/song'
  const requests: unknown[][] = []
  const request = (async (...args: unknown[]) => {
    requests.push(args)
    return { statusCode, body: { 'subsonic-response': { status: 'ok', song: { id: returnedId, path: 'Album/曲目.flac', title: 'Track' } } } }
  }) as typeof needle
  const detailClient = new NavidromeClient(config.navidrome, request)
  assert.equal((await detailClient.getSong('a/song'))?.path, 'Album/曲目.flac')
  assert.equal(requests[0][1], `${newUrl}/rest/getSong`)
  assert.equal((requests[0][2] as { id: string }).id, 'a/song')
  assert.equal((requests[0][3] as { follow_max: number }).follow_max, 0)
  returnedId = 'unrelated'
  assert.equal(await detailClient.getSong('a/song'), null)
  statusCode = 302
  returnedId = 'a/song'
  assert.equal(await detailClient.getSong('a/song'), null)
})
