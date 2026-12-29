import assert from 'node:assert/strict'
import { createHash, createHmac } from 'node:crypto'
import test from 'node:test'
import { Mina, SpeakerError, type Session, type Speaker } from '../src/core/xiaoai/mina.js'
import { supportsText } from '../src/core/xiaoai/miot.js'

const speaker: Speaker = { id: 'mina-id', miotDid: '1234', hardware: 'LX05', name: '客厅', presence: 'online' }
const ssecurity = Buffer.alloc(16, 42).toString('base64')
const primary = { uid: '123', token: 'primary', did: 'client' }
const session: Session = { ...primary, miot: { token: 'home', ssecurity } }
const qr = { did: 'client', image: '', pollUrl: 'https://account.xiaomi.com/poll', expires: Date.now() + 10000 }

test('QR exchanges a rotated grant for independent credentials; device listing hides the MIoT did', async () => {
  const client = new Mina(async (input, init) => {
    const url = new URL(String(input))
    const cookie = new Headers(init?.headers).get('cookie')
    if (url.pathname === '/poll') return Response.json({ userId: 123, passToken: 'initial' })
    if (url.pathname === '/pass/serviceLogin') {
      const home = url.searchParams.get('sid') === 'xiaomiio'
      assert.match(cookie!, home ? /passToken=rotated;/ : /passToken=initial;/)
      return Response.json(
        { nonce: 456, ssecurity, location: `https://api.io.mi.com/${home ? 'home' : 'primary'}` },
        { headers: { 'set-cookie': 'passToken=rotated; HttpOnly' } },
      )
    }
    if (url.pathname.endsWith('/device_list')) {
      assert.doesNotMatch(cookie!, /home|initial|rotated/)
      return Response.json({ code: 0, data: [{ deviceID: 'mina-id', hardware: 'LX05', miotDID: '1234' }] })
    }
    assert.equal(cookie, null)
    return new Response('', { headers: { 'set-cookie': `serviceToken=${url.pathname.slice(1)}; Path=/` } })
  })
  const linked = await client.poll(qr)
  assert.equal(linked?.token, 'primary')
  assert.equal(linked?.refreshToken, 'rotated')
  assert.ok(linked?.tokenAt)
  assert.deepEqual({ ...linked, tokenAt: 0 }, { ...session, refreshToken: 'rotated', tokenAt: 0 })
  assert.doesNotMatch(JSON.stringify(linked), /initial/)
  const devices = await client.devices(linked!)
  assert.equal(devices[0].miotDid, '1234')
  assert.doesNotMatch(JSON.stringify(devices), /1234|miotDid/)
})

test('MIoT action is signed for execute-text-directive, not TTS or wake-up', async () => {
  const text = '播放晴天 & 夜曲'
  const actions = [] as unknown[]
  const client = new Mina(async (input, init) => {
    assert.equal(String(input), 'https://api.io.mi.com/app/miotspec/action')
    assert.equal(init?.method, 'POST')
    assert.equal(init?.redirect, 'manual')
    assert.equal(new Headers(init?.headers).get('cookie'), 'userId=123; serviceToken=home; PassportDeviceId=client')
    const form = init?.body as URLSearchParams
    const data = form.get('data')!
    const n = form.get('_nonce')!
    const nonce = Buffer.from(n, 'base64')
    assert.equal(nonce.length, 12)
    assert.ok(Math.abs(nonce.readUInt32BE(8) - Math.floor(Date.now() / 60000)) <= 1)
    const key = createHash('sha256')
      .update(Buffer.concat([Buffer.from(ssecurity, 'base64'), nonce]))
      .digest()
    const signature = createHmac('sha256', key)
      .update(['/miotspec/action', key.toString('base64'), n, 'data=' + data].join('&'))
      .digest('base64')
    assert.equal(form.get('signature'), signature)
    actions.push(JSON.parse(data).params)
    return Response.json({ code: 0, result: { code: 0 } })
  })
  for (const [hardware, siid, aiid, silent] of [
    ['lx05', 5, 5, false],
    ['L05B', 5, 4, false],
    ['L16A', 7, 4, false],
    ['LX04', 5, 4, 1],
    ['X08C', 3, 5, 1],
    ['L06A', 5, 5, 1],
  ] as const) {
    assert.equal(supportsText(hardware), true)
    await client.execute(session, { ...speaker, hardware }, text)
    assert.deepEqual(actions.pop(), { did: '1234', siid, aiid, in: [text, silent] })
  }
})

test('old authorizations, unknown models, malformed did or empty directive make no requests', async () => {
  let requests = 0
  const client = new Mina(async () => {
    requests++
    throw Error('unexpected')
  })
  await assert.rejects(client.execute(primary, speaker, '播放晴天'), /重新扫码/)
  for (const hardware of ['M01A', 'unknown', 'constructor']) {
    assert.equal(supportsText(hardware), false)
    await assert.rejects(client.execute(session, { ...speaker, hardware }, '播放晴天'), /不支持/)
  }
  for (const miotDid of ['abc', '0', undefined])
    await assert.rejects(client.execute(session, { ...speaker, miotDid }, '播放晴天'), /设备编号/)
  for (const text of [' ', 'a\nb', 'x'.repeat(201)])
    await assert.rejects(client.execute(session, speaker, text), SpeakerError)
  assert.equal(requests, 0)
})

test('MIoT errors do not leak raw responses, report false success or replay commands', async () => {
  for (const [response, pattern] of [
    [new Response('', { status: 401 }), /重新扫码/],
    [Response.json({ code: 3, message: 'auth secret' }), /重新扫码/],
    [Response.json({ code: 0, result: { code: -1 } }), /未确认/],
    [Response.json({ code: 0 }), /未确认/],
    [new Response('secret'), /无法确认/],
  ] as const) {
    let requests = 0
    const client = new Mina(async () => {
      requests++
      return response
    })
    await assert.rejects(
      client.execute(session, speaker, '播放晴天'),
      (e) => e instanceof SpeakerError && pattern.test(e.message) && !e.message.includes('secret'),
    )
    assert.equal(requests, 1)
  }
})
