import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as flush } from 'node:timers/promises'
import test, { type TestContext } from 'node:test'
import Fastify from 'fastify'
import {
  Mina,
  SpeakerError,
  SpeakerReauthError,
  SpeakerUnauthorizedError,
  type Session,
  type Speaker,
} from '../src/core/xiaoai/mina.js'

const configDir = mkdtempSync(join(tmpdir(), 'hub-xiaoai-refresh-'))
process.env.CONFIG_DIR = process.env.DATA_DIR = configDir
const { xiaoaiRoutes } = await import('../src/routes/xiaoai.js')
const { registerAuthGuard } = await import('../src/routes/auth.js')
const { createSession } = await import('../src/core/auth/index.js')

const expired: Session = {
  uid: '123',
  did: 'client',
  token: 'expired-access',
  refreshToken: 'refresh-1',
  cUserId: 'c-user',
  tokenAt: 1,
  miot: { token: 'old-home', ssecurity: 'old-ssecurity' },
}

test('refresh uses the persisted passToken, keeps rotations and renews both service tokens', async () => {
  const requests: { path: string; cookie: string }[] = []
  const client = new Mina(async (input, init) => {
    const url = new URL(String(input))
    const cookie = new Headers(init?.headers).get('cookie') || ''
    requests.push({ path: url.pathname, cookie })
    if (url.pathname === '/pass/serviceLogin') {
      const sid = url.searchParams.get('sid')
      assert.ok(sid === 'micoapi' || sid === 'xiaomiio')
      assert.match(cookie, /userId=123/)
      assert.match(cookie, /deviceId=client/)
      assert.match(cookie, /cUserId=c-user/)
      assert.match(cookie, /sdkVersion=3\.8\.6/)
      assert.match(cookie, sid === 'micoapi' ? /passToken=refresh-1/ : /passToken=rot-micoapi/)
      return Response.json(
        {
          code: 0,
          location: `https://api2.mina.mi.com/sts-${sid}`,
          nonce: 1234567890123456789,
          ssecurity: `ssecurity-${sid}`,
        },
        { headers: { 'set-cookie': `passToken=rot-${sid}; Path=/` } },
      )
    }
    assert.equal(cookie, '')
    if (url.pathname === '/sts-micoapi')
      return new Response('', { status: 302, headers: { 'set-cookie': 'serviceToken=token-micoapi; Path=/' } })
    if (url.pathname === '/sts-xiaomiio')
      return new Response('', { status: 302, headers: { 'set-cookie': 'serviceToken=token-xiaomiio; Path=/' } })
    throw new Error('unexpected request')
  })

  const next = await client.refresh(expired)
  assert.equal(next.token, 'token-micoapi')
  assert.deepEqual(next.miot, { token: 'token-xiaomiio', ssecurity: 'ssecurity-xiaomiio' })
  assert.equal(next.refreshToken, 'rot-xiaomiio')
  assert.ok(next.tokenAt && next.tokenAt > expired.tokenAt!)
  assert.equal(next.reauth, undefined)
  assert.equal(expired.token, 'expired-access')
  assert.equal(expired.refreshToken, 'refresh-1')
  assert.deepEqual(requests.map((request) => request.path), [
    '/pass/serviceLogin',
    '/sts-micoapi',
    '/pass/serviceLogin',
    '/sts-xiaomiio',
  ])
  for (const request of requests.filter((request) => request.path.startsWith('/sts')))
    assert.doesNotMatch(request.cookie, /passToken|refresh/)
})

test('an explicitly rejected passToken is terminal, while transient refresh failures stay retryable', async () => {
  for (const response of [() => Response.json({ code: 70016 }), () => new Response('', { status: 401 })]) {
    const client = new Mina(async () => response())
    await assert.rejects(
      client.refresh(expired),
      (error: unknown) =>
        error instanceof SpeakerReauthError &&
        /重新扫码/.test(error.message) &&
        !error.message.includes('refresh-1') &&
        !error.message.includes('expired-access'),
    )
  }

  const stsRejected = new Mina(async (input) => {
    const url = new URL(String(input))
    if (url.pathname === '/pass/serviceLogin')
      return Response.json({ code: 0, location: 'https://api2.mina.mi.com/sts', nonce: 1, ssecurity: 'sec' })
    return new Response('', { status: 401 })
  })
  await assert.rejects(
    stsRejected.refresh(expired),
    (error: unknown) => error instanceof SpeakerReauthError,
  )

  for (const failure of [() => new Response('', { status: 503 }), () => Promise.reject(new Error('network down'))]) {
    let requests = 0
    const client = new Mina(async () => {
      requests++
      return failure()
    })
    await assert.rejects(
      client.refresh(expired),
      (error: unknown) => error instanceof Error && !(error instanceof SpeakerReauthError),
    )
    assert.equal(requests, 1)
  }

  let requests = 0
  const legacy = new Mina(async () => {
    requests++
    throw new Error('must not refresh without a passToken')
  })
  await assert.rejects(
    legacy.refresh({ ...expired, refreshToken: undefined }),
    (error: unknown) => error instanceof SpeakerReauthError,
  )
  assert.equal(requests, 0)
})

test('a transient Mi Home failure still returns the renewed Mina token and keeps retryable state', async () => {
  const client = new Mina(async (input) => {
    const url = new URL(String(input))
    if (url.pathname === '/pass/serviceLogin' && url.searchParams.get('sid') === 'micoapi') {
      return Response.json(
        { code: 0, location: 'https://api2.mina.mi.com/sts', nonce: 123, ssecurity: 'sec' },
        { headers: { 'set-cookie': 'passToken=rotated-primary; Path=/' } },
      )
    }
    if (url.pathname === '/sts')
      return new Response('', { status: 302, headers: { 'set-cookie': 'serviceToken=fresh-primary; Path=/' } })
    if (url.pathname === '/pass/serviceLogin') return new Response('', { status: 503 })
    throw new Error('unexpected request')
  })
  const next = await client.refresh(expired)
  assert.equal(next.token, 'fresh-primary')
  assert.equal(next.refreshToken, 'rotated-primary')
  assert.deepEqual(next.miot, expired.miot)
  assert.equal(next.reauth, undefined)
})

test('app-level auth codes are also classified as retryable token failures', async () => {
  const client = new Mina(async () => Response.json({ code: 401, message: 'serviceToken auth expired' }))
  await assert.rejects(
    client.devices(expired),
    (error: unknown) => error instanceof SpeakerUnauthorizedError,
  )
  await assert.rejects(
    client.command(expired, 'home', { method: 'player_get_play_status', message: {} }),
    (error: unknown) => error instanceof SpeakerUnauthorizedError,
  )
  await assert.rejects(
    client.conversations(expired, { id: 'home', name: '客厅', hardware: 'LX05', presence: 'online' }),
    (error: unknown) => error instanceof SpeakerUnauthorizedError,
  )
})

function responseBody(app: ReturnType<typeof Fastify>) {
  return async (url: string, cookie: string, payload?: object) =>
    app.inject({ method: payload ? 'POST' : 'GET', url, headers: { cookie, 'x-musichub-speaker': '1' }, payload })
}

async function routeFixture(
  t: TestContext,
  options: {
    session: Session
    dir?: string
    refresh?: (session: Session) => Promise<Session>
    devices?: (session: Session, speaker: Speaker | undefined) => Promise<Speaker[]>
    command?: (session: Session) => Promise<object>
    conversations?: (session: Session) => Promise<{ rows: object[]; next: null }>
  },
) {
  const dir = options.dir ?? mkdtempSync(join(tmpdir(), 'hub-xiaoai-route-'))
  if (!options.dir)
    writeFileSync(join(dir, 'xiaoai.json'), JSON.stringify({ base: 'http://nas', session: options.session }), { mode: 0o600 })
  const calls = { refresh: 0, devices: 0, command: 0, conversations: 0 }
  const app = Fastify()
  t.after(() => app.close())
  registerAuthGuard(app)
  await app.register(xiaoaiRoutes, {
    dir,
    mina: {
      start: async () => {
        throw new Error('unused')
      },
      poll: async () => {
        throw new Error('unused')
      },
      refresh: async (session) => {
        calls.refresh++
        if (!options.refresh) throw new SpeakerReauthError('小米授权已失效，请重新扫码')
        return options.refresh(session)
      },
      devices: async (session) => {
        calls.devices++
        return options.devices
          ? options.devices(session, undefined)
          : [{ id: 'home', name: '客厅', hardware: 'LX05', presence: 'online' }]
      },
      command: async (session) => {
        calls.command++
        return options.command ? options.command(session) : { ok: true }
      },
      conversations: async (session) => {
        calls.conversations++
        return options.conversations ? options.conversations(session) : { rows: [], next: null }
      },
    },
  })
  const cookie = `ro_sess=${createSession()}`
  return { dir, app, cookie, calls, request: responseBody(app) }
}

function persisted(dir: string): { session: Session } {
  return JSON.parse(readFileSync(join(dir, 'xiaoai.json'), 'utf8'))
}

test('an expired access token is renewed once, the call is retried, and the new session is saved for restart', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-xiaoai-route-'))
  writeFileSync(join(dir, 'xiaoai.json'), JSON.stringify({ base: 'http://nas', session: expired }), { mode: 0o600 })
  const tokens: string[] = []
  const renewed = { ...expired, token: 'fresh-access', refreshToken: 'refresh-2', tokenAt: 99, miot: { token: 'new-home', ssecurity: 'new-ssecurity' } }
  const mina = {
    start: async () => {
      throw new Error('unused')
    },
    poll: async () => {
      throw new Error('unused')
    },
    refresh: async (session: Session) => {
      assert.equal(session.refreshToken, 'refresh-1')
      return { ...renewed }
    },
    devices: async (session: Session): Promise<Speaker[]> => {
      tokens.push(session.token)
      if (session.token === 'expired-access') throw new SpeakerUnauthorizedError('小米授权已过期，请重新扫码')
      return [{ id: 'home', name: '客厅', hardware: 'LX05', presence: 'online' }]
    },
    command: async () => ({ status: 1 }),
  }
  const app = Fastify()
  t.after(() => app.close())
  registerAuthGuard(app)
  await app.register(xiaoaiRoutes, { dir, mina })
  const cookie = `ro_sess=${createSession()}`
  const response = await app.inject({ url: '/api/v1/xiaoai/devices', headers: { cookie } })
  assert.equal(response.statusCode, 200)
  assert.equal(response.json().devices[0].id, 'home')
  assert.deepEqual(tokens, ['expired-access', 'fresh-access'])
  assert.doesNotMatch(response.body, /expired-access|fresh-access|refresh-1|refresh-2|new-home|new-ssecurity/)
  const saved = persisted(dir)
  assert.equal(saved.session.token, 'fresh-access')
  assert.equal(saved.session.refreshToken, 'refresh-2')
  assert.equal(saved.session.tokenAt, 99)
  assert.equal(saved.session.miot?.token, 'new-home')
  assert.equal(saved.session.reauth, undefined)
  assert.equal(statSync(join(dir, 'xiaoai.json')).mode & 0o777, 0o600)

  const app2 = Fastify()
  t.after(() => app2.close())
  registerAuthGuard(app2)
  const restartTokens: string[] = []
  await app2.register(xiaoaiRoutes, {
    dir,
    mina: {
      start: mina.start,
      poll: mina.poll,
      refresh: async () => {
        throw new Error('restart must use the persisted token without another refresh')
      },
      devices: async (session) => {
        restartTokens.push(session.token)
        return [{ id: 'home', name: '客厅', hardware: 'LX05', presence: 'online' }]
      },
      command: mina.command,
    },
  })
  const afterRestart = await app2.inject({ url: '/api/v1/xiaoai/devices', headers: { cookie } })
  assert.equal(afterRestart.statusCode, 200)
  assert.deepEqual(restartTokens, ['fresh-access'])
})

test('concurrent expired-token calls share one refresh and each retries at most once', async (t) => {
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const tokens: string[] = []
  const fixture = await routeFixture(t, {
    session: expired,
    refresh: async (session) => {
      await gate
      return { ...session, token: 'fresh-access', refreshToken: 'refresh-2', tokenAt: 2 }
    },
    devices: async (session) => {
      tokens.push(session.token)
      if (session.token === 'expired-access') throw new SpeakerUnauthorizedError('小米授权已过期，请重新扫码')
      return [{ id: 'home', name: '客厅', hardware: 'LX05', presence: 'online' }]
    },
  })
  const first = fixture.request('/api/v1/xiaoai/devices', fixture.cookie)
  const second = fixture.request('/api/v1/xiaoai/devices', fixture.cookie)
  for (let i = 0; i < 20 && tokens.length < 2; ++i) await flush()
  assert.deepEqual(tokens, ['expired-access', 'expired-access'])
  release()
  assert.deepEqual((await Promise.all([first, second])).map((response) => response.statusCode), [200, 200])
  assert.equal(fixture.calls.refresh, 1)
  assert.deepEqual(tokens, ['expired-access', 'expired-access', 'fresh-access', 'fresh-access'])
})

test('a rejected refresh marks reauth and stops retrying; another request does not hammer Xiaomi', async (t) => {
  const fixture = await routeFixture(t, {
    session: expired,
    refresh: async () => {
      throw new SpeakerReauthError('小米授权已失效，请重新扫码')
    },
    devices: async () => {
      throw new SpeakerUnauthorizedError('小米授权已过期，请重新扫码')
    },
  })
  const first = await fixture.request('/api/v1/xiaoai/devices', fixture.cookie)
  assert.equal(first.statusCode, 502)
  assert.match(first.json().error, /重新扫码/)
  assert.equal(fixture.calls.refresh, 1)
  assert.equal(fixture.calls.devices, 1)
  assert.equal(persisted(fixture.dir).session.reauth, true)
  const status = await fixture.request('/api/v1/xiaoai', fixture.cookie)
  assert.deepEqual(status.json(), { linked: true, reauthRequired: true, base: 'http://nas' })
  const second = await fixture.request('/api/v1/xiaoai/devices', fixture.cookie)
  assert.equal(second.statusCode, 502)
  assert.equal(fixture.calls.refresh, 1)
  assert.equal(fixture.calls.devices, 1)
})

test('a renewed token that is rejected again is a real failure and is not refreshed a second time', async (t) => {
  const fixture = await routeFixture(t, {
    session: expired,
    refresh: async (session) => ({ ...session, token: 'still-rejected', refreshToken: 'refresh-2', tokenAt: 2 }),
    devices: async () => {
      throw new SpeakerUnauthorizedError('小米授权已过期，请重新扫码')
    },
  })
  const response = await fixture.request('/api/v1/xiaoai/devices', fixture.cookie)
  assert.equal(response.statusCode, 502)
  assert.match(response.json().error, /重新扫码/)
  assert.equal(fixture.calls.refresh, 1)
  assert.equal(fixture.calls.devices, 2)
  assert.equal(persisted(fixture.dir).session.reauth, true)
})

test('a transient refresh failure does not clear the login or demand a new scan', async (t) => {
  let attempts = 0
  const fixture = await routeFixture(t, {
    session: expired,
    refresh: async (session) => {
      attempts++
      if (attempts === 1) throw new SpeakerError('小米服务暂不可用 (503)')
      return { ...session, token: 'fresh-access', refreshToken: 'refresh-2', tokenAt: 2 }
    },
    devices: async (session) => {
      if (session.token === 'expired-access') throw new SpeakerUnauthorizedError('小米授权已过期，请重新扫码')
      return [{ id: 'home', name: '客厅', hardware: 'LX05', presence: 'online' }]
    },
  })
  const first = await fixture.request('/api/v1/xiaoai/devices', fixture.cookie)
  assert.equal(first.statusCode, 502)
  assert.doesNotMatch(first.body, /重新扫码/)
  assert.equal(persisted(fixture.dir).session.reauth, undefined)
  const second = await fixture.request('/api/v1/xiaoai/devices', fixture.cookie)
  assert.equal(second.statusCode, 200)
  assert.equal(fixture.calls.refresh, 2)
  assert.equal(persisted(fixture.dir).session.token, 'fresh-access')
})

test('a legacy session without a refresh token cannot renew and is marked for rescan without requests', async (t) => {
  const fixture = await routeFixture(t, {
    session: { ...expired, refreshToken: undefined },
    devices: async () => {
      throw new SpeakerUnauthorizedError('小米授权已过期，请重新扫码')
    },
  })
  const response = await fixture.request('/api/v1/xiaoai/devices', fixture.cookie)
  assert.equal(response.statusCode, 502)
  assert.match(response.json().error, /重新扫码/)
  assert.equal(fixture.calls.refresh, 0)
  assert.equal(fixture.calls.devices, 1)
  assert.equal(persisted(fixture.dir).session.reauth, true)
})
