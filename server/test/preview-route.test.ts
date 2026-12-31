import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import Fastify from 'fastify'

test('preview resolves through the cross-source orchestrator and reports failures', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-preview-'))
  Object.assign(process.env, {
    DATA_DIR: dir,
    CONFIG_DIR: dir,
    CONFIG_PATH: '',
    RO_CONFIG: '',
    RO_DB_DIR: join(dir, 'db'),
    RO_VOLUMES_FILE: '',
    RO_LOG_LEVEL: 'silent',
  })
  const { sourceEngine } = await import('../src/core/source-engine/index.js')
  const { orchestrator } = await import('../src/core/orchestrator/index.js')
  const { previewRoutes } = await import('../src/routes/preview.js')
  const app = Fastify()
  t.after(() => app.close())
  await app.register(previewRoutes)

  const source = {
    id: 'fixture',
    enabled: true,
    status: 'ready',
    sources: { wy: { qualitys: ['128k'] } },
  }
  let sources: unknown[] = [source]
  t.mock.method(sourceEngine, 'list', () => sources as never)

  const musicInfo = { songmid: '123', name: '忘不掉的你', singer: '测试歌手', interval: '04:21' }
  const calls: Record<string, unknown>[] = []
  let resolve: (input: { musicInfo: unknown }) => Promise<unknown> = async input => ({
    result: {
      url: 'https://cdn.test/song.mp3',
      quality: '128k',
      sourceId: 'fixture',
      sourceName: 'Fixture',
      platform: 'kw',
      musicInfo: input.musicInfo,
      toggled: true,
    },
    attempts: [],
  })
  t.mock.method(orchestrator, 'resolveUrl', (input: Record<string, unknown>) => {
    calls.push(input)
    return resolve(input)
  })

  const invalidPlatform = await app.inject({
    method: 'POST',
    url: '/api/v1/preview',
    payload: { platform: 'unknown', musicInfo },
  })
  assert.equal(invalidPlatform.statusCode, 400)

  const missingInfo = await app.inject({
    method: 'POST',
    url: '/api/v1/preview',
    payload: { platform: 'wy' },
  })
  assert.equal(missingInfo.statusCode, 400)

  sources = []
  const noSource = await app.inject({
    method: 'POST',
    url: '/api/v1/preview',
    payload: { platform: 'wy', musicInfo },
  })
  assert.equal(noSource.statusCode, 503)
  assert.equal(noSource.json().error, '没有可用音源支持该平台试听')
  assert.equal(calls.length, 0)

  sources = [source]
  const ok = await app.inject({
    method: 'POST',
    url: '/api/v1/preview',
    payload: { platform: 'wy', musicInfo },
  })
  assert.equal(ok.statusCode, 200, ok.body)
  assert.deepEqual(ok.json(), {
    url: 'https://cdn.test/song.mp3',
    quality: '128k',
    sourceId: 'fixture',
    platform: 'kw',
    toggled: true,
  })
  assert.deepEqual(calls.at(-1), {
    platform: 'wy',
    musicInfo,
    quality: '128k',
    allowToggleSource: true,
  })

  resolve = async () => {
    throw new Error('所有音源均未取到 URL')
  }
  const failed = await app.inject({
    method: 'POST',
    url: '/api/v1/preview',
    payload: { platform: 'wy', musicInfo },
  })
  assert.equal(failed.statusCode, 503)
  assert.match(failed.json().error, /所有音源均未取到 URL/)
})
