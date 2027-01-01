import assert from 'node:assert/strict'
import test from 'node:test'
import Fastify from 'fastify'
import { config } from '../src/core/config.js'
import { MusicScraperError } from '../src/core/scrape/music-scraper.js'
import { musicScraperRoutes } from '../src/routes/music-scraper.js'

test('music scraper routes browse, create and poll a batch job', async (t) => {
  const savedAuth = { ...config.auth }
  Object.assign(config.auth, { enabled: false })
  t.after(() => { Object.assign(config.auth, savedAuth) })
  const calls: Array<{ method: string; value: unknown }> = []
  let job = {
    id: '11111111-1111-4111-8111-111111111111',
    status: 'running',
    root: '/music',
    fields: ['cover', 'album'],
    total: 1,
    completed: 0,
    updated: 0,
    skipped: 0,
    failed: 0,
    results: [],
    createdAt: 1,
  }
  const service = {
    async browse(query: { root?: string; path?: string }) {
      calls.push({ method: 'browse', value: query })
      return { roots: [{ id: '/music', name: '/music', localPath: 'library' }], root: '/music', path: 'Artist', parent: '', directories: [], files: [], audioCount: 0 }
    },
    createJob(body: unknown) {
      calls.push({ method: 'createJob', value: body })
      job = { ...job, status: 'done', completed: 1, updated: 1, results: [{ order: 0, path: 'Artist/song.mp3', fileName: 'song.mp3', status: 'updated', applied: ['cover', 'album'], missing: [] }] }
      return job
    },
    getJob(id: string) {
      calls.push({ method: 'getJob', value: id })
      if (id === 'missing') return undefined
      return job
    },
  }
  const app = Fastify()
  t.after(() => app.close())
  await app.register(musicScraperRoutes, { service: service as never })

  const browse = await app.inject({ url: '/api/v1/music-scraper/browse?root=/music&path=Artist' })
  assert.equal(browse.statusCode, 200)
  assert.equal(browse.json().root, '/music')
  assert.equal(browse.headers['cache-control'], 'no-store')

  const create = await app.inject({
    method: 'POST', url: '/api/v1/music-scraper/jobs',
    payload: { root: '/music', files: ['Artist/song.mp3'], fields: ['cover', 'album'] },
  })
  assert.equal(create.statusCode, 201)
  assert.equal(create.json().status, 'done')
  assert.equal(create.json().updated, 1)

  const poll = await app.inject({ url: `/api/v1/music-scraper/jobs/${job.id}` })
  assert.equal(poll.statusCode, 200)
  assert.equal(poll.json().results[0].applied.length, 2)
  assert.equal((await app.inject({ url: '/api/v1/music-scraper/jobs/missing' })).statusCode, 404)
  assert.deepEqual(calls.map(call => call.method), ['browse', 'createJob', 'getJob', 'getJob'])
})

test('music scraper routes surface validation errors and reject invalid service IDs', async (t) => {
  const savedAuth = { ...config.auth }
  Object.assign(config.auth, { enabled: false })
  t.after(() => { Object.assign(config.auth, savedAuth) })
  const service = {
    async browse() { throw new MusicScraperError(409, '尚未配置曲库本地目录映射') },
    createJob() { throw new MusicScraperError(400, '请选择要刮削的内容') },
    getJob() { throw new MusicScraperError(400, '任务 ID 无效') },
  }
  const app = Fastify()
  t.after(() => app.close())
  await app.register(musicScraperRoutes, { service: service as never })
  const browse = await app.inject({ url: '/api/v1/music-scraper/browse' })
  assert.equal(browse.statusCode, 409)
  assert.match(browse.json().error, /目录映射/)
  const create = await app.inject({ method: 'POST', url: '/api/v1/music-scraper/jobs', payload: {} })
  assert.equal(create.statusCode, 400)
  assert.match(create.json().error, /刮削/)
  const poll = await app.inject({ url: '/api/v1/music-scraper/jobs/bad-id' })
  assert.equal(poll.statusCode, 400)
})
