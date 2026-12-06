import assert from 'node:assert/strict'
import { test } from 'node:test'
import Fastify from 'fastify'
import sharp from 'sharp'
import { config } from '../src/core/config.js'
import { createSession, destroySession, SESSION_COOKIE } from '../src/core/auth/index.js'
import { registerAuthGuard } from '../src/routes/auth.js'
import { trackArtworkRoutes } from '../src/routes/track-artwork.js'

test('prepare a known provider image for Web cover replacement without following redirects', async t => {
  const app = Fastify()
  const saved = { ...config.auth }
  Object.assign(config.auth, { enabled: true, apiKey: 'art-fixture-key' })
  const token = createSession()
  t.after(async () => { await app.close(); destroySession(token); Object.assign(config.auth, saved) })
  registerAuthGuard(app)
  const png = await sharp({ create: { width: 16, height: 16, channels: 3, background: '#667766' } }).png().toBuffer()
  let calls = 0
  await app.register(trackArtworkRoutes, { fetchImage: async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    calls++
    assert.equal(init?.redirect, 'error')
    assert.equal(input, 'https://p2.music.126.net/fixture.png')
    return new Response(new Uint8Array(png), { headers: { 'content-type': 'image/png' } })
  } })
  const url = '/api/v1/track-artwork/prepare'
  const imageUrl = 'http://p2.music.126.net/fixture.png'
  const send = (source: string, headers: Record<string, string>) => app.inject({ method: 'POST', url, headers, payload: { url: source } })
  const cookie = { cookie: `${SESSION_COOKIE}=${token}` }
  assert.equal((await send(imageUrl, {})).statusCode, 401)
  assert.equal((await send(imageUrl, { 'x-api-key': config.auth.apiKey })).statusCode, 403)
  assert.equal((await send('https://example.test/fixture.png', cookie)).statusCode, 400)
  assert.equal(calls, 0)
  const ready = await send(imageUrl, cookie)
  assert.equal(ready.statusCode, 200, ready.body)
  assert.equal(ready.headers['cache-control'], 'no-store')
  const { mimeType, base64 } = ready.json()
  assert.equal(mimeType, 'image/jpeg')
  assert.equal((await sharp(Buffer.from(base64, 'base64')).metadata()).format, 'jpeg')
  assert.equal(calls, 1)
})
