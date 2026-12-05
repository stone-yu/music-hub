import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import YAML from 'yaml'

test('local volume file selects separate roots and locates config under data', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'music-hub-local-volumes-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const data = path.join(root, 'state'), music = path.join(root, 'media')
  const configDir = path.join(data, 'config')
  const volumeFile = path.join(root, 'volumes.yaml')
  await fs.writeFile(volumeFile, YAML.stringify({ dataDir: './state', musicDir: music }))
  await fs.mkdir(configDir, { recursive: true })
  const expected = YAML.parse(await fs.readFile(new URL('../../config.example.yaml', import.meta.url), 'utf8'))
  expected.download.dir = 'incoming'
  expected.scrape.libraryMappings = [{ remoteDir: '.', localDir: 'library' }]
  await fs.writeFile(path.join(configDir, 'config.yaml'), YAML.stringify(expected))
  for (const key of ['CONFIG_PATH', 'RO_CONFIG', 'CONFIG_DIR', 'RO_CONFIG_DIR', 'DATA_DIR', 'RO_DATA_DIR', 'RO_MUSIC_DIR']) delete process.env[key]
  process.env.RO_VOLUMES_FILE = volumeFile

  const cfg = await import('../src/core/config.js')
  assert.equal(cfg.DATA_DIR, data)
  assert.equal(cfg.CONFIG_DIR, configDir)
  assert.equal(cfg.MUSIC_DIR, music)
  assert.equal(cfg.config.sources.dir, path.join(data, 'sources'))
  assert.equal(cfg.config.download.dir, path.join(music, 'incoming'))
  assert.equal(cfg.config.scrape.libraryMappings?.[0]?.localDir, path.join(music, 'library'))
  assert.equal(await cfg.resolveMusicSubdirectory('sorted', { create: true }), path.join(music, 'sorted'))
  await assert.rejects(cfg.resolveMusicSubdirectory(configDir))
  cfg.patchConfig({ download: { dir: 'new-downloads' } })
  assert.equal(cfg.loadConfig().download.dir, path.join(music, 'new-downloads'))
})
