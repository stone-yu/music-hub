import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import Fastify from 'fastify'
import YAML from 'yaml'

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return
    await delay(10)
  }
  assert.fail('condition not reached')
}

test('named organize target and library mapping settings, submission, and persisted execution', async t => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'music-hub-targets-'))
  const dataDir = path.join(temp, 'data')
  const configPath = path.join(temp, 'config.yaml')
  const downloads = path.join(dataDir, 'downloads')
  const outside = path.join(temp, 'outside')
  await fs.mkdir(downloads, { recursive: true })
  await fs.mkdir(outside)
  await fs.symlink(outside, path.join(dataDir, 'linked'), 'dir')
  const seed = YAML.parse(await fs.readFile(new URL('../../config.example.yaml', import.meta.url), 'utf8'))
  seed.auth.enabled = true
  seed.download.dir = 'data/downloads'
  seed.scrape = { enabled: true, autoOnDownload: true, targetDir: 'data/legacy', libraryRemoteDir: '/music', libraryLocalDir: 'data/legacy-library' }
  await fs.writeFile(configPath, YAML.stringify(seed))
  const originalEnv = { ...process.env }
  process.env.CONFIG_PATH = configPath
  process.env.DATA_DIR = dataDir
  delete process.env.RO_DB_DIR
  process.env.RO_AUTH_APIKEY = 'test-only-api-key'
  process.env.RO_LOG_LEVEL = 'silent'
  t.after(async () => {
    for (const key of ['CONFIG_PATH', 'DATA_DIR', 'RO_DB_DIR', 'RO_AUTH_APIKEY', 'RO_LOG_LEVEL']) {
      if (originalEnv[key] === undefined) delete process.env[key]
      else process.env[key] = originalEnv[key]
    }
    await fs.rm(temp, { recursive: true, force: true })
  })

  const { config, loadConfig } = await import('../src/core/config.js')
  const { registerAuthGuard } = await import('../src/routes/auth.js')
  const { createSession, destroySession } = await import('../src/core/auth/index.js')
  const { settingsRoutes } = await import('../src/routes/settings.js')
  const { clientRoutes } = await import('../src/routes/client.js')
  const { downloadRoutes } = await import('../src/routes/download.js')
  const { playlistRoutes } = await import('../src/routes/playlists.js')
  const { scrapeRoutes } = await import('../src/routes/scrape.js')
  const { initDb, taskStore } = await import('../src/core/db/index.js')
  const { scrapeStore } = await import('../src/core/db/scrape.js')
  const { playlistStore } = await import('../src/core/db/playlists.js')
  const { orchestrator } = await import('../src/core/orchestrator/index.js')
  const { scrapeOrchestrator } = await import('../src/core/scrape/orchestrator.js')
  const { readScrapeTargetSnapshot } = await import('../src/core/scrape/targets.js')
  const { navidromeClient } = await import('../src/core/navidrome/client.js')
  const { library } = await import('../src/core/library/cache.js')

  t.mock.method(orchestrator, 'resolveUrl', async () => { throw new Error('test download intercepted before I/O') })
  t.mock.method(navidromeClient, 'startScanAndWait', async () => {})
  t.mock.method(library, 'refresh', () => {})
  const db = initDb()
  const app = Fastify()
  registerAuthGuard(app)
  await app.register(settingsRoutes)
  await app.register(clientRoutes)
  await app.register(downloadRoutes)
  await app.register(playlistRoutes)
  await app.register(scrapeRoutes)
  const token = createSession()
  const headers = { cookie: `ro_sess=${token}` }
  const apiHeaders = { 'x-api-key': 'test-only-api-key' }
  t.after(async () => { destroySession(token); await app.close(); db.close() })
  const settingsUrl = '/api/v1/settings'
  const get = async () => (await app.inject({ url: settingsUrl, headers: apiHeaders })).json()
  const patch = (scrape: object) => app.inject({ method: 'PATCH', url: settingsUrl, headers, payload: { scrape } })
  const targets = [{ id: 'archive', name: ' Archive ', dir: 'archive' }, { id: 'new', name: 'New', dir: 'new' }]
  const mappings = [{ remoteDir: '/music/', localDir: 'library' }, { remoteDir: '/music/Jazz', localDir: 'library/jazz' }]
  const track = { platform: 'wy', musicInfo: { songmid: '1', name: 'track', singer: 'artist', albumName: 'album' } }
  const playlist = playlistStore.create('targets')
  playlistStore.addItem(playlist.id, track.platform, track.musicInfo as never)
  const playlistDownload = `/api/v1/playlists/${playlist.id}/download`
  const post = (url: string, payload: object) => app.inject({ method: 'POST', url, headers, payload })
  const persisted = (id: string) => readScrapeTargetSnapshot(taskStore.get(id)!.music_info)
  let archivedId: string, withoutTarget: string, unsafeId: string, legacyId: string

  await t.test('persists sanitized settings without exposing host-local paths or secrets', async () => {
    const before = await get()
    assert.deepEqual(before.scrape.libraryMappings, [{ remoteDir: '/music', localDir: 'legacy-library' }])
    assert.equal(config.scrape.libraryMappings, undefined)
    const legacy = await post('/api/v1/download', track)
    assert.equal(legacy.statusCode, 201)
    legacyId = legacy.json().id
    assert.deepEqual(persisted(legacyId), { id: null, dir: path.join(dataDir, 'legacy') })
    for (const change of [{ targetDirs: targets }, { defaultTargetId: '' }, { libraryMappings: mappings }]) {
      const denied = await app.inject({ method: 'PATCH', url: settingsUrl, headers: apiHeaders, payload: { scrape: change } })
      assert.equal(denied.statusCode, 403)
    }
    const saved = await patch({ targetDirs: targets, defaultTargetId: 'new', libraryMappings: mappings })
    assert.equal(saved.statusCode, 200, saved.payload)
    const after = await get()
    assert.deepEqual(after.scrape.targetDirs, [{ ...targets[0], name: 'Archive' }, targets[1]])
    assert.equal(after.scrape.defaultTargetId, 'new')
    assert.deepEqual(after.scrape.libraryMappings, [{ ...mappings[0], remoteDir: '/music' }, mappings[1]])
    assert.equal(after.scrape.targetDir, 'legacy')
    assert.doesNotMatch(JSON.stringify(after), /music-hub-targets-|test-only-api-key/)
    assert.equal(loadConfig().scrape.targetDirs?.[0]?.dir, path.join(dataDir, 'archive'))
    assert.equal(loadConfig().scrape.libraryMappings?.[0]?.localDir, path.join(dataDir, 'library'))
    assert.equal(YAML.parse(await fs.readFile(configPath, 'utf8')).scrape.libraryMappings[0].localDir, 'data/library')
  })

  await t.test('browser settings round-trip full paths without changing the default API view', async () => {
    const url = `${settingsUrl}?pathFormat=absolute`
    assert.equal((await app.inject({ url, headers: apiHeaders })).statusCode, 403)
    const initial = await app.inject({ url, headers })
    assert.equal(initial.statusCode, 200)
    assert.equal(initial.headers['cache-control'], 'no-store')
    const view = initial.json()
    assert.equal(view.dataRoot, dataDir)
    assert.equal(view.download.dir, path.join(dataDir, 'downloads'))
    assert.equal(view.scrape.targetDir, path.join(dataDir, 'legacy'))
    assert.equal(view.scrape.targetDirs[0].dir, path.join(dataDir, 'archive'))
    assert.deepEqual(view.scrape.libraryMappings[0], { remoteDir: '/music', localDir: path.join(dataDir, 'library') })
    const saved = await app.inject({ method: 'PATCH', url: settingsUrl, headers, payload: {
      download: { dir: view.download.dir },
      scrape: { targetDirs: view.scrape.targetDirs, libraryMappings: view.scrape.libraryMappings },
    } })
    assert.equal(saved.statusCode, 200, saved.payload)
    const relative = await get()
    assert.equal(relative.download.dir, 'downloads')
    assert.equal(relative.scrape.targetDirs[0].dir, 'archive')
    assert.ok(!Object.hasOwn(relative, 'dataRoot'))
    const outside = path.resolve(dataDir, '..', 'outside')
    assert.equal((await patch({ libraryMappings: [{ remoteDir: '/music', localDir: outside }] })).statusCode, 400)
  })

  await t.test('rejects malformed, duplicate, dangling, and out-of-root settings without changing saved YAML', async () => {
    const before = await fs.readFile(configPath, 'utf8')
    for (const invalid of [
      { targetDirs: {} }, { targetDirs: [{ id: 'incomplete', dir: 'archive' }] },
      { targetDirs: [targets[0], { ...targets[1], id: 'archive' }] },
      { targetDirs: [targets[0], { ...targets[1], dir: 'archive/.' }] },
      { targetDirs: [{ ...targets[1], dir: '../outside' }] },
      { targetDirs: [{ ...targets[1], dir: 'linked/subdir' }] },
      { targetDirs: [{ ...targets[1], dir: '.' }] },
      { targetDirs: [targets[0]] }, { defaultTargetId: 'unknown' },
      { libraryMappings: [{ remoteDir: '/music' }] },
      { libraryMappings: [{ remoteDir: '/music/../escape', localDir: 'library' }] },
      { libraryMappings: [mappings[0], { ...mappings[1], remoteDir: '//music' }] },
      { libraryMappings: [mappings[0], { ...mappings[1], localDir: 'library/.' }] },
      { libraryMappings: [{ ...mappings[0], localDir: 'linked' }] },
    ]) {
      const res = await patch(invalid)
      assert.equal(res.statusCode, 400, JSON.stringify(invalid))
    }
    assert.equal(await fs.readFile(configPath, 'utf8'), before)
    assert.equal((await patch({ libraryMappings: [] })).statusCode, 200)
    assert.deepEqual(loadConfig().scrape.libraryMappings, [])
    assert.deepEqual((await get()).scrape.libraryMappings, [])
  })

  await t.test('client endpoints verify APPKEY and use server defaults when queueing', async () => {
    const client = '/api/v1/client'
    for (const credentials of [{}, headers, { 'x-api-key': 'wrong-key' }]) {
      assert.equal((await app.inject({ url: `${client}/connection`, headers: credentials })).statusCode, 401)
    }
    const ok = await app.inject({ url: `${client}/connection`, headers: { authorization: 'Bearer test-only-api-key' } })
    assert.equal(ok.statusCode, 200)
    assert.equal(ok.headers['cache-control'], 'no-store')
    assert.deepEqual(ok.json(), { ok: true, service: 'music-hub', apiVersion: 1 })
    config.auth.enabled = false
    try { assert.equal((await app.inject(`${client}/connection`)).statusCode, 401) }
    finally { config.auth.enabled = true }
    const options = (await app.inject({ url: `${client}/download-options`, headers: apiHeaders })).json()
    assert.equal(options.download.path, 'downloads')
    assert.equal(options.scrape.defaultTarget.id, 'new')
    assert.deepEqual(options.scrape.libraryMappings, [])
    const previousMappings = config.scrape.libraryMappings
    try {
      config.scrape.libraryMappings = [{ remoteDir: '/nav/music', localDir: path.join(dataDir, 'library') }]
      const configured = await app.inject({ url: `${client}/download-options`, headers: apiHeaders })
      assert.deepEqual(configured.json().scrape.libraryMappings, [{ remoteDir: '/nav/music', localDir: 'library' }])
    } finally { config.scrape.libraryMappings = previousMappings }
    assert.deepEqual(options.scrape.targets.map((target: { id: string }) => target.id), ['archive', 'new'])
    assert.doesNotMatch(JSON.stringify(options), /test-only-api-key|music-hub-targets-/)
    assert.ok(Array.isArray((await app.inject({ url: `${client}/sources`, headers: apiHeaders })).json().sources))
    const defaultQuality = config.download.defaultQuality
    config.download.defaultQuality = '320k'
    const auto = config.scrape.autoOnDownload
    try {
      for (const autoOnDownload of [true, false]) {
        config.scrape.autoOnDownload = autoOnDownload
        const response = await app.inject({ method: 'POST', url: `${client}/download`, headers: apiHeaders, payload: track })
        assert.equal(response.statusCode, 201, response.payload)
        const { id, status } = response.json()
        assert.equal(status, 'pending')
        assert.equal(taskStore.get(id)?.requested_quality, '320k')
        assert.deepEqual(persisted(id), autoOnDownload ? { id: 'new', dir: path.join(dataDir, 'new') } : null)
      }
      const batch = { method: 'POST' as const, url: `${client}/download/batch`, payload: { items: [track, { ...track, platform: 'invalid' }], scrapeTargetId: '' } }
      assert.equal((await app.inject({ ...batch, headers })).statusCode, 401)
      const response = await app.inject({ ...batch, headers: apiHeaders })
      assert.equal(response.statusCode, 201)
      const { accepted, rejected } = response.json()
      assert.deepEqual(accepted.map((item: { index: number }) => item.index), [0])
      assert.deepEqual(rejected.map((item: { index: number }) => item.index), [1])
      assert.equal(taskStore.get(accepted[0].id)?.requested_quality, '320k')
      assert.equal(persisted(accepted[0].id), null)
    } finally {
      config.scrape.autoOnDownload = auto
      config.download.defaultQuality = defaultQuality
    }
  })

  await t.test('single, batch and playlist resolve IDs before enqueue and persist a common frozen target', async () => {
    const routes = [['/api/v1/download', track], ['/api/v1/download/batch', { items: [track, track] }], [playlistDownload, {}]] as const
    const before = taskStore.list().length
    for (const [url, body] of routes) {
      for (const scrapeTargetId of [null, false, 'unknown', '../archive']) {
        assert.equal((await post(url, { ...body, scrapeTargetId })).statusCode, 400)
      }
    }
    assert.equal(taskStore.list().length, before)
    assert.equal((await patch({ enabled: false })).statusCode, 200)
    assert.equal((await post('/api/v1/download', { ...track, scrapeTargetId: 'archive' })).statusCode, 409)
    assert.equal((await patch({ enabled: true })).statusCode, 200)
    for (const [url, body] of routes) {
      const res = await post(url, body)
      assert.equal(res.statusCode, 201, res.payload)
      const result = res.json()
      const ids = result.id ? [result.id] : result.accepted.map((entry: { id: string }) => entry.id)
      for (const id of ids) assert.deepEqual(persisted(id), { id: 'new', dir: path.join(dataDir, 'new') })
    }
    assert.equal((await patch({ autoOnDownload: false })).statusCode, 200)
    const explicit = await post('/api/v1/download', { ...track, scrapeTargetId: 'archive' })
    assert.equal(explicit.statusCode, 201, explicit.payload)
    archivedId = explicit.json().id
    const skip = await post(playlistDownload, { scrapeTargetId: '' })
    assert.equal(skip.statusCode, 201, skip.payload)
    withoutTarget = skip.json().accepted[0].id
    assert.equal(persisted(withoutTarget), null)
    const unsafe = await post('/api/v1/download', { ...track, scrapeTargetId: 'archive' })
    assert.equal(unsafe.statusCode, 201, unsafe.payload)
    unsafeId = unsafe.json().id
    await waitFor(() => taskStore.list().every(row => row.status === 'failed'))
  })

  await t.test('uses the original location after settings change and revalidates containment at organization', async () => {
    assert.equal((await patch({ targetDirs: [{ ...targets[0], dir: 'different' }, targets[1]], enabled: false })).statusCode, 200)
    const stored = { id: 'archive', dir: path.join(dataDir, 'archive') }
    assert.deepEqual(persisted(archivedId), stored)
    const retry = await post(`/api/v1/tasks/${archivedId}/retry`, {})
    assert.equal(retry.statusCode, 200, retry.payload)
    await waitFor(() => taskStore.get(archivedId)?.status === 'failed')
    assert.deepEqual(persisted(archivedId), stored)
    const events = new EventEmitter()
    scrapeOrchestrator.attachToDownloadQueue(events)
    const markCompleted = async (id: string) => {
      const filePath = path.join(downloads, `${id}.mp3`)
      await fs.writeFile(filePath, id)
      taskStore.update(id, { status: 'completed', file_path: filePath })
      events.emit('task:completed', { id, filePath, name: 'track', singer: 'artist', album: 'album' })
      return filePath
    }
    await markCompleted(archivedId)
    await waitFor(() => scrapeStore.findByDownloadTask(archivedId)?.status === 'done')
    assert.equal(await fs.readFile(path.join(dataDir, 'archive', 'artist', 'album', 'track - artist.mp3'), 'utf8'), archivedId)
    const skippedPath = await markCompleted(withoutTarget)
    assert.equal(scrapeStore.findByDownloadTask(withoutTarget), undefined)
    assert.equal(await fs.readFile(skippedPath, 'utf8'), withoutTarget)
    const manual = await post(`/api/v1/scrape/tasks/${withoutTarget}`, {})
    assert.equal(manual.statusCode, 200, manual.payload)
    await waitFor(() => scrapeStore.findByDownloadTask(withoutTarget)?.status === 'done')
    assert.equal(scrapeStore.findByDownloadTask(withoutTarget)?.target_dir, path.join(dataDir, 'new'))

    // A symlink appearing inside the frozen location after submission must never be followed.
    await fs.symlink(outside, path.join(dataDir, 'archive', 'unsafe-artist'), 'dir')
    const unsafeSource = path.join(downloads, `${unsafeId}.mp3`)
    await fs.writeFile(unsafeSource, unsafeId)
    taskStore.update(unsafeId, { status: 'completed', file_path: unsafeSource })
    events.emit('task:completed_with_warnings', { id: unsafeId, filePath: unsafeSource, name: 'track', singer: 'unsafe-artist', album: 'album' })
    await waitFor(() => scrapeStore.findByDownloadTask(unsafeId)?.status === 'failed')
    assert.deepEqual(await fs.readdir(outside), [])
    assert.equal(await fs.readFile(unsafeSource, 'utf8'), unsafeId)

    // Older SQLite rows have no snapshot and still follow current automatic settings.
    const legacyInput = JSON.parse(taskStore.get(legacyId)!.music_info)
    delete legacyInput.scrapeTargetSnapshot
    taskStore.update(legacyId, { music_info: JSON.stringify(legacyInput) })
    assert.equal((await patch({ enabled: true, autoOnDownload: true })).statusCode, 200)
    await markCompleted(legacyId)
    await waitFor(() => scrapeStore.findByDownloadTask(legacyId)?.status === 'done')
    assert.equal(scrapeStore.findByDownloadTask(legacyId)?.target_dir, path.join(dataDir, 'new'))
  })
})
