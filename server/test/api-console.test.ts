import { test } from 'node:test'
import assert from 'node:assert/strict'
import Fastify from 'fastify'
import { registerApiConsole } from '../src/routes/api-console.js'

function fixture() {
  const app = Fastify()
  registerApiConsole(app, {
    isKeyCall: req => req.headers['x-api-key'] === 'fixture-key',
    canViewRecords: req => req.headers.cookie === 'fixture-session',
  })
  app.post('/api/v1/tasks/:id', async (_req, reply) => reply.code(422).send({ ok: false }))
  return app
}

const calls = '/api/v1/api-console/calls'
const viewer = { cookie: 'fixture-session' }

test('records completed APPKEY calls without exposing request data', async t => {
  const app = fixture()
  t.after(() => app.close())
  const target = '/api/v1/tasks/private-id?secret=private-query'
  await app.inject({ method: 'POST', url: target, headers: viewer })
  const call = await app.inject({ method: 'POST', url: target, headers: { 'x-api-key': 'fixture-key' }, payload: { data: 'private-body' } })
  assert.equal(call.statusCode, 422)
  const denied = await app.inject({ url: calls, headers: { 'x-api-key': 'fixture-key' } })
  assert.equal(denied.statusCode, 403)
  const result = await app.inject({ url: calls, headers: viewer })
  assert.equal(result.statusCode, 200)
  assert.equal(result.headers['cache-control'], 'no-store')
  assert.equal(result.json().records.length, 1)
  const [record] = result.json().records
  assert.equal(record.path, '/api/v1/tasks/:id')
  assert.equal(record.method, 'POST')
  assert.equal(record.status, 422)
  assert.ok(record.durationMs >= 0)
  assert.doesNotMatch(result.body, /fixture-key|private-(id|query|body)/)
})

test('API catalog is populated and call history is bounded', async t => {
  const app = fixture()
  t.after(() => app.close())
  const catalog = await app.inject('/api/v1/api-console/endpoints')
  const endpoints = catalog.json().endpoints as { method: string; path: string; group: string }[]
  assert.ok(endpoints.some(endpoint => endpoint.path === '/api/v1/download/batch'))
  assert.deepEqual(endpoints.filter(endpoint => endpoint.group === '客户端').map(endpoint => `${endpoint.method} ${endpoint.path}`), [
    'GET /api/v1/client/connection', 'GET /api/v1/client/download-options', 'GET /api/v1/client/sources',
    'POST /api/v1/client/lyrics',
    'GET /api/v1/client/metadata/capabilities', 'POST /api/v1/client/metadata/read', 'POST /api/v1/client/metadata/cover/read',
    'PATCH /api/v1/client/metadata', 'POST /api/v1/client/download',
    'POST /api/v1/client/download/batch',
  ])
  for (let i = 0; i < 202; ++i) {
    await app.inject({ method: 'POST', url: `/api/v1/tasks/${i}`, headers: { 'x-api-key': 'fixture-key' } })
  }
  const result = (await app.inject({ url: calls, headers: viewer })).json()
  assert.equal(result.limit, 200)
  assert.equal(result.records.length, 200)
  assert.ok(result.records[0].time >= result.records.at(-1).time)
})
