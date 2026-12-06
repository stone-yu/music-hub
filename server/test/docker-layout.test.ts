import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import Fastify from 'fastify'
import YAML from 'yaml'

// Model two independent bind mounts without touching a real data or music directory.
test('Docker keeps application state separate from download, organize and library paths', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'music-hub-docker-layout-'))
  const data = path.join(root, 'data'), music = path.join(root, 'music')
  const conf = path.join(data, 'config', 'config.yaml')
  const app = Fastify()
  t.after(async () => {
    await app.close()
    await fs.rm(root, { recursive: true, force: true })
  })
  const example = YAML.parse(await fs.readFile(new URL('../../config.example.yaml', import.meta.url), 'utf8'))
  example.auth.enabled = false
  example.auth.apiKey = 'layout-fixture-key'
  example.download.dir = '/app/data/downloads'
  example.scrape.targetDirs = [{ id: 'sorted', name: 'Sorted', dir: 'data/sorted' }]
  example.scrape.defaultTargetId = 'sorted'
  example.scrape.libraryMappings = [{ remoteDir: '/remote', localDir: '/app/data/library' }]
  example.sources.dir = '/app/data/sources'
  await fs.mkdir(path.dirname(conf), { recursive: true })
  await fs.writeFile(conf, YAML.stringify(example))

  for (const key of ['CONFIG_PATH', 'RO_CONFIG', 'CONFIG_DIR', 'DATA_DIR', 'RO_DB_DIR', 'RO_AUTH_APIKEY']) delete process.env[key]
  Object.assign(process.env, { RO_DATA_DIR: data, RO_CONFIG_DIR: path.dirname(conf), RO_MUSIC_DIR: music })

  const { config, loadConfig, resolveMusicSubdirectory, resolveFileInDirectory } = await import('../src/core/config.js')
  const { initDb } = await import('../src/core/db/index.js')
  const { organizeFile } = await import('../src/core/scrape/organize.js')
  const { settingsRoutes } = await import('../src/routes/settings.js')
  const { clientRoutes } = await import('../src/routes/client.js')
  const db = initDb()
  t.after(() => db.close())
  await app.register(settingsRoutes)
  await app.register(clientRoutes)

  assert.equal(db.name, path.join(data, 'db', 'ro.db'))
  assert.equal(config.sources.dir, path.join(data, 'sources'))
  assert.equal(config.download.dir, path.join(music, 'downloads'))
  assert.equal(config.scrape.targetDirs?.[0]?.dir, path.join(music, 'sorted'))
  assert.equal(config.scrape.libraryMappings?.[0]?.localDir, path.join(music, 'library'))

  const settings = (await app.inject('/api/v1/settings?pathFormat=absolute')).json()
  assert.equal(settings.musicRoot, music)
  assert.equal(settings.download.dir, path.join(music, 'downloads'))
  const options = (await app.inject({ url: '/api/v1/client/download-options', headers: { 'x-api-key': 'layout-fixture-key' } })).json()
  assert.equal(options.download.path, 'downloads')
  assert.equal(options.scrape.defaultTarget.path, 'sorted')
  assert.deepEqual(options.scrape.libraryMappings, [{ remoteDir: '/remote', localDir: 'library' }])

  await fs.symlink(data, path.join(await resolveMusicSubdirectory('downloads', { create: true }), 'state-link'))
  await assert.rejects(resolveMusicSubdirectory('downloads/state-link/db', { create: true }))
  await assert.rejects(resolveFileInDirectory(config.download.dir, conf))
  for (const payload of [
    { download: { dir: path.join(data, 'downloads') } },
    { scrape: { targetDirs: [{ id: 'sorted', name: 'Sorted', dir: path.join(data, 'db') }] } },
    { scrape: { libraryMappings: [{ remoteDir: '/remote', localDir: path.dirname(conf) }] } },
  ]) assert.equal((await app.inject({ method: 'PATCH', url: '/api/v1/settings', payload })).statusCode, 400)

  const file = path.join(music, 'downloads', 'fixture.mp3')
  await fs.writeFile(file, 'fixture audio')
  const result = await organizeFile(file, 'Fixture', 'Artist', 'Album', config.scrape.targetDirs![0]!.dir)
  assert.equal(result.targetPath, path.join(music, 'sorted', 'Artist', 'Album', 'Fixture - Artist.mp3'))
  assert.equal(await fs.readFile(result.targetPath, 'utf8'), 'fixture audio')
  await assert.rejects(fs.stat(path.join(data, 'downloads')))

  const dir = path.join(music, 'data', 'other')
  const saved = await app.inject({ method: 'PATCH', url: '/api/v1/settings', payload: { download: { dir } } })
  assert.equal(saved.statusCode, 200, saved.payload)
  assert.equal(loadConfig().download.dir, dir)
  assert.equal(YAML.parse(await fs.readFile(conf, 'utf8')).download.dir, dir)
})
