import { test } from 'node:test'
import assert from 'node:assert/strict'
import Fastify from 'fastify'
import { settingsRoutes, validSettingsPatch } from '../src/routes/settings.js'
import { createSession, destroySession } from '../src/core/auth/index.js'

test('directory settings accept typed fields but not unrelated config or prototype keys', () => {
  assert.equal(validSettingsPatch({ download: { dir: '', concurrency: 2 }, scrape: { targetDir: 'organized', libraryRemoteDir: '/music', libraryLocalDir: 'music' } }), true)
  assert.equal(validSettingsPatch({ download: { dir: 5 } }), false)
  assert.equal(validSettingsPatch({ navidrome: { url: 'http://example.test' } }), false)
  assert.equal(validSettingsPatch({ scrape: { targetDir: null } }), false)
  assert.equal(validSettingsPatch(JSON.parse('{"download":{"__proto__":{"dir":"outside"}}}')), false)
})

test('settings rejects traversal and never patches configuration for invalid directories', async t => {
  const app = Fastify()
  const token = createSession()
  t.after(() => { destroySession(token); return app.close() })
  await app.register(settingsRoutes)
  const url = '/api/v1/settings'
  const headers = { cookie: `ro_sess=${token}` }
  const before = (await app.inject({ url, headers })).json()
  for (const payload of [{ download: { dir: '../outside' } }, { scrape: { targetDir: '../outside' } }, { scrape: { libraryLocalDir: '../outside' } }, { scrape: { libraryRemoteDir: '/music/../other' } }]) {
    const reply = await app.inject({ method: 'PATCH', url, headers, payload })
    assert.equal(reply.statusCode, 400)
  }
  const after = (await app.inject({ url, headers })).json()
  assert.deepEqual(after, before)
})
