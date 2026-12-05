import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import Database from 'better-sqlite3'
import Fastify from 'fastify'
import YAML from 'yaml'

test('config and mounted data directories', async (t) => {
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), 'music-hub-directories-'))
  const configDir = path.join(sandbox, 'config')
  const dataDir = path.join(sandbox, 'data')
  const configPath = path.join(configDir, 'config.yaml')
  const downloads = path.join(dataDir, 'downloads')
  const outside = path.join(sandbox, 'outside')
  let db: Database.Database | undefined

  t.after(async () => {
    db?.close()
    await fs.rm(sandbox, { recursive: true, force: true })
  })

  await fs.mkdir(configDir)
  await fs.mkdir(downloads, { recursive: true })
  await fs.mkdir(outside)
  const legacyDb = new Database(path.join(dataDir, 'ro.db'))
  legacyDb.exec('CREATE TABLE legacy_marker (id INTEGER)')
  legacyDb.close()
  const example = fileURLToPath(new URL('../../config.example.yaml', import.meta.url))
  const initial = YAML.parse(await fs.readFile(example, 'utf8'))
  initial.download.dir = 'data/downloads'
  initial.scrape.targetDir = '/app/data/scraped'
  delete initial.scrape.libraryLocalDir
  delete initial.scrape.libraryRemoteDir
  initial.navidrome = { url: 'http://your-navidrome:4533/', user: 'admin', password: '', musicDir: 'data/scraped' }
  await fs.writeFile(configPath, YAML.stringify(initial))

  delete process.env.CONFIG_PATH
  delete process.env.RO_CONFIG
  delete process.env.CONFIG_DIR
  delete process.env.DATA_DIR
  delete process.env.RO_DB_DIR
  process.env.RO_CONFIG_DIR = configDir
  process.env.RO_DATA_DIR = dataDir
  process.env.LOGIN_PASSWORD = 'login-secret-from-env'
  process.env.RO_AUTH_APIKEY = 'api-key-from-env'
  process.env.NAVIDROME_URL = 'http://env-navidrome:4533/'
  process.env.NAVIDROME_USER = 'env-user'
  process.env.NAVIDROME_PASS = 'password-from-env'

  const { config, DATA_DIR, loadConfig, patchConfig, resolveMusicSubdirectory, resolveFileInDirectory } = await import('../src/core/config.js')

  await t.test('rebases known legacy data paths, without guessing a local library mapping', () => {
    assert.equal(DATA_DIR, dataDir)
    assert.equal(config.download.dir, downloads)
    assert.equal(config.scrape.targetDir, path.join(dataDir, 'scraped'))
    assert.equal(config.sources.dir, path.join(dataDir, 'sources'))
    assert.equal(config.scrape.libraryLocalDir, '')
    assert.equal(config.scrape.libraryRemoteDir, '')
    assert.equal(config.navidrome.url, '')
    assert.equal(config.navidrome.user, '')
    assert.equal(config.navidrome.password, '')
  })

  await t.test('keeps blanks across saves/reloads, preserves omitted env secrets, and does not publish a failed patch', async () => {
    patchConfig({ download: { dir: '  ' }, scrape: { targetDir: '', libraryLocalDir: 'data/music', libraryRemoteDir: '/music' }, navidrome: { url: 'http://saved:4533/' } })
    const reloaded = loadConfig()
    assert.equal(reloaded.download.dir, '')
    assert.equal(reloaded.scrape.targetDir, '')
    assert.equal(reloaded.scrape.libraryLocalDir, path.join(dataDir, 'data', 'music'))
    assert.equal(reloaded.scrape.libraryRemoteDir, '/music')
    assert.equal(reloaded.navidrome.url, 'http://saved:4533/')
    assert.equal(reloaded.navidrome.user, '')
    assert.equal(reloaded.navidrome.password, '')
    const raw = await fs.readFile(configPath, 'utf8')
    assert.doesNotMatch(raw, /login-secret-from-env|api-key-from-env|password-from-env|env-user/)
    const backup = `${configPath}.backup`
    await fs.rename(configPath, backup)
    await fs.mkdir(configPath)
    try {
      assert.throws(() => patchConfig({ download: { dir: 'other' } }))
      assert.equal(config.download.dir, '')
      assert.deepEqual((await fs.readdir(configDir)).sort(), ['config.yaml', 'config.yaml.backup'])
    } finally {
      await fs.rmdir(configPath)
      await fs.rename(backup, configPath)
    }
  })

  await t.test('requires a first-run password for a fresh production config mount', async () => {
    const originalNodeEnv = process.env.NODE_ENV
    const originalPassword = process.env.LOGIN_PASSWORD
    const backup = `${configPath}.backup`
    await fs.rename(configPath, backup)
    try {
      process.env.NODE_ENV = 'production'
      delete process.env.LOGIN_PASSWORD
      assert.throws(loadConfig, /Set LOGIN_PASSWORD/)
      process.env.LOGIN_PASSWORD = 'test-first-start'
      const fresh = loadConfig()
      assert.equal(fresh.auth.webLogin.password, 'test-first-start')
      assert.equal(fresh.download.dir, '')
      assert.equal(fresh.scrape.targetDir, '')
      await assert.rejects(fs.stat(configPath))
    } finally {
      if (originalNodeEnv === undefined) delete process.env.NODE_ENV
      else process.env.NODE_ENV = originalNodeEnv
      if (originalPassword === undefined) delete process.env.LOGIN_PASSWORD
      else process.env.LOGIN_PASSWORD = originalPassword
      await fs.rename(backup, configPath)
    }
  })

  await t.test('confines directory and file paths, including nonexistent descendants and symlink leaves', async () => {
    await fs.writeFile(path.join(outside, 'outside.mp3'), 'outside')
    await fs.writeFile(path.join(downloads, 'track.mp3'), 'download')
    await fs.symlink(outside, path.join(dataDir, 'linked-directory'), 'dir')
    await fs.symlink(path.join(outside, 'outside.mp3'), path.join(downloads, 'linked.mp3'), 'file')
    await fs.symlink(path.join(outside, 'absent.mp3'), path.join(downloads, 'dangling.mp3'), 'file')
    assert.equal(await resolveMusicSubdirectory('   '), '')
    assert.equal(await resolveMusicSubdirectory('fresh/inner'), path.join(dataDir, 'fresh', 'inner'))
    await assert.rejects(fs.stat(path.join(dataDir, 'fresh')))
    await resolveMusicSubdirectory('fresh/inner', { create: true })
    assert.equal((await fs.stat(path.join(dataDir, 'fresh', 'inner'))).isDirectory(), true)
    for (const entry of [dataDir, '.', '../outside', 'downloads/../sources', path.join(sandbox, 'data-other'), 'linked-directory/nested', 'downloads/track.mp3']) {
      await assert.rejects(resolveMusicSubdirectory(entry, { create: true }))
    }
    assert.equal(await resolveFileInDirectory(downloads, 'track.mp3'), path.join(downloads, 'track.mp3'))
    for (const entry of ['linked.mp3', 'dangling.mp3', '../outside/outside.mp3', path.join(outside, 'outside.mp3')]) {
      await assert.rejects(resolveFileInDirectory(downloads, entry, { mustExist: false }))
    }
    assert.deepEqual(await fs.readdir(outside), ['outside.mp3'])
  })

  await t.test('reuses the old root-level database and leaves blank-directory requests unqueued', async () => {
    const { initDb, taskStore } = await import('../src/core/db/index.js')
    const { playlistStore } = await import('../src/core/db/playlists.js')
    const { downloadRoutes } = await import('../src/routes/download.js')
    const { playlistRoutes } = await import('../src/routes/playlists.js')
    const { scrapeRoutes } = await import('../src/routes/scrape.js')
    const { scrapeOrchestrator } = await import('../src/core/scrape/orchestrator.js')
    const { downloader } = await import('../src/core/download/index.js')
    db = initDb()
    assert.deepEqual(db.prepare('SELECT name FROM sqlite_master WHERE name = ?').get('legacy_marker'), { name: 'legacy_marker' })
    const app = Fastify({ logger: false })
    await app.register(downloadRoutes)
    await app.register(playlistRoutes)
    await app.register(scrapeRoutes)
    try {
      const musicInfo = { songmid: '1', name: 'track', singer: 'artist' }
      const item = { platform: 'wy', musicInfo }
      const playlist = playlistStore.create('playlist')
      playlistStore.addItem(playlist.id, item.platform, musicInfo as never)
      for (const [url, payload] of [
        ['/api/v1/download', item],
        ['/api/v1/download/batch', { items: [item] }],
        [`/api/v1/playlists/${playlist.id}/download`, {}],
        ['/api/v1/tasks/task/retry', {}],
        ['/api/v1/scrape/tasks/task', {}],
        ['/api/v1/scrape/organize', { filePath: 'track.mp3', name: 'track' }],
      ] as const) {
        const result = await app.inject({ method: 'POST', url, payload })
        assert.equal(result.statusCode, 409, `${url}: ${result.payload}`)
      }
      await assert.rejects(downloader.download('http://127.0.0.1:1/track.mp3', '128k', musicInfo, musicInfo as never), /未配置下载目录/)
      assert.deepEqual(taskStore.list(), [])
      const queueEvents = new EventEmitter()
      scrapeOrchestrator.attachToDownloadQueue(queueEvents)
      queueEvents.emit('task:completed', { id: 'skipped', name: 'track', filePath: path.join(downloads, 'track.mp3') })
      assert.deepEqual(scrapeOrchestrator.list(), [])
    } finally {
      await app.close()
    }
  })

  await t.test('organization refuses a linked target or an outside source and never overwrites a collision', async () => {
    const { organizeFile } = await import('../src/core/scrape/organize.js')
    patchConfig({ download: { dir: 'downloads' }, scrape: { targetDir: 'scraped' } })
    const target = config.scrape.targetDir
    await fs.mkdir(target)
    await fs.symlink(outside, path.join(target, 'linked-artist'), 'dir')
    const source = path.join(downloads, 'track.mp3')
    await assert.rejects(organizeFile(source, 'track', 'linked-artist', 'album', target))
    await assert.rejects(organizeFile(path.join(outside, 'outside.mp3'), 'track', 'artist', 'album', target))
    assert.equal(await fs.readFile(source, 'utf8'), 'download')
    assert.deepEqual(await fs.readdir(outside), ['outside.mp3'])
    const first = await organizeFile(source, 'track', '..', '.', target)
    assert.equal(first.targetPath, path.join(target, 'Unknown', 'Unknown', 'track - Unknown.mp3'))
    await fs.writeFile(source, 'second')
    const second = await organizeFile(source, 'track', '..', '.', target)
    assert.equal(second.targetPath, path.join(target, 'Unknown', 'Unknown', 'track - Unknown_1.mp3'))
    assert.equal(await fs.readFile(first.targetPath, 'utf8'), 'download')
    assert.equal(await fs.readFile(second.targetPath, 'utf8'), 'second')
    await assert.rejects(fs.stat(source))
  })
})
