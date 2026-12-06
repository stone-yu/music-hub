import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import multipart from '@fastify/multipart'
import Fastify from 'fastify'
import { SourceEngine } from '../src/core/source-engine/index.js'
import { sourceRoutes } from '../src/routes/sources.js'

function script(version: string) {
  return `// @name Shared source title
// @version ${version}
lx.on(lx.EVENT_NAMES.request, () => 'https://example.invalid/${version}');
lx.send(lx.EVENT_NAMES.inited, { sources: { kw: { type: 'music', actions: ['musicUrl'], qualitys: ['128k'] } } });
`
}

async function fixture(t: TestContext, hotReload = false) {
  const dir = await mkdtemp(join(tmpdir(), 'musichub-source-import-'))
  const engine = new SourceEngine({ dir, hotReload })
  const app = Fastify()
  t.after(async () => {
    await app.close()
    await engine.stop()
    await rm(dir, { recursive: true, force: true })
  })
  await app.register(multipart)
  await app.register(sourceRoutes, { engine })
  const paste = (name: string | undefined, content: string) => app.inject({
    method: 'POST', url: '/api/v1/sources/import/content', payload: { name, content },
  })
  const upload = (filename: string, content: string) => app.inject({
    method: 'POST', url: '/api/v1/sources/upload',
    headers: { 'content-type': 'multipart/form-data; boundary=musichub-test-boundary' },
    payload: [
      '--musichub-test-boundary',
      `Content-Disposition: form-data; name="file"; filename="${filename}"`,
      'Content-Type: application/javascript', '', content,
      '--musichub-test-boundary--', '',
    ].join('\r\n'),
  })
  const online = (url: string, name?: string) => app.inject({
    method: 'POST', url: '/api/v1/sources/import/url', payload: { url, name },
  })
  const disable = async (id: string) => {
    const res = await app.inject({ method: 'PATCH', url: `/api/v1/sources/${id}/enabled`, payload: { enabled: false } })
    assert.equal(res.statusCode, 200, res.body)
  }
  return { dir, engine, app, paste, upload, online, disable }
}

async function loopbackScripts(t: TestContext, scripts: Record<string, string>) {
  const server = createServer((req, res) => {
    const name = new URL(req.url!, 'http://localhost').pathname
    const body = scripts[name]
    res.writeHead(body ? 200 : 404, { 'content-type': 'text/plain; charset=utf-8' })
    res.end(body)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise<void>((resolve, reject) => {
    server.close(err => err ? reject(err) : resolve())
  }))
  const address = server.address()
  assert(address && typeof address === 'object')
  return `http://127.0.0.1:${address.port}`
}

test('content, multipart, and URL imports with colliding filenames preserve distinct scripts and IDs', async t => {
  const { dir, engine, app, paste, upload, online, disable } = await fixture(t)
  const texts = [script('content'), script('file'), script('url')]
  const base = await loopbackScripts(t, { '/shared_source.js': texts[2] })
  const first = await paste('shared source.JS', texts[0])
  assert.equal(first.statusCode, 201, first.body)
  const original = first.json()
  assert.equal(original.id, 'shared_source')
  assert.equal(original.reused, false)
  await disable(original.id)
  const originalRecord = engine.get(original.id)

  const second = await upload('shared_source.js', texts[1])
  const third = await online(`${base}/shared_source.js?raw=1#not-part-of-the-name`)
  assert.equal(second.statusCode, 201, second.body)
  assert.equal(third.statusCode, 201, third.body)
  const imported = [original, second.json(), third.json()]
  const ids = imported.map(source => source.id)
  assert.equal(new Set(ids).size, 3)
  assert(ids.slice(1).every(id => id.startsWith('shared_source-')))
  assert(imported.every(source => source.name === 'Shared source title' && !source.reused))
  for (const [index, id] of ids.entries()) {
    assert.equal(await readFile(join(dir, `${id}.js`), 'utf8'), texts[index])
  }

  // The watcher uses loadAll() too; an import must not force a reload of the first worker.
  await engine.loadAll()
  assert.equal(engine.get(original.id), originalRecord)
  const list = await app.inject({ url: '/api/v1/sources' })
  const { sources } = list.json<{ sources: Array<{ id: string; version: string; enabled: boolean }> }>()
  assert.deepEqual(sources.map(source => [source.id, source.version, source.enabled]), [
    [ids[0], 'content', false], [ids[1], 'file', true], [ids[2], 'url', true],
  ])
  assert.equal(await engine.getMusicUrlExact(ids[1], 'kw', {}, '128k'), 'https://example.invalid/file')
  assert.equal(await engine.getMusicUrlExact(ids[2], 'kw', {}, '128k'), 'https://example.invalid/url')

  await engine.stop()
  await engine.start()
  assert.deepEqual(engine.list().map(source => source.id).sort(), [...ids].sort())
})

test('byte-identical retries via every import route reuse the original without reloading or re-enabling it', async t => {
  const { dir, engine, paste, upload, online, disable } = await fixture(t)
  const content = script('same')
  const base = await loopbackScripts(t, { '/different-name.js': content })
  const first = await paste(undefined, content)
  assert.equal(first.statusCode, 201, first.body)
  const id = first.json().id
  await disable(id)
  const original = engine.get(id)
  for (const duplicate of [
    await paste('pasted-alias.js', content),
    await upload('file-alias.js', content),
    await online(`${base}/different-name.js`),
  ]) {
    assert.equal(duplicate.statusCode, 200, duplicate.body)
    assert.equal(duplicate.json().id, id)
    assert.equal(duplicate.json().enabled, false)
    assert.equal(duplicate.json().reused, true)
  }
  assert.equal(engine.get(id), original)
  assert.deepEqual(await readdir(dir), [`${id}.js`])
})

test('parallel imports reuse identical requests and reserve distinct IDs for different bytes', async t => {
  const { dir, paste } = await fixture(t)
  const responses = await Promise.all([
    paste('parallel.js', script('first')),
    paste('parallel.js', script('second')),
    paste('parallel.js', script('second')),
  ])
  assert.equal(responses[0].statusCode, 201, responses[0].body)
  assert.deepEqual(responses.slice(1).map(res => res.statusCode).sort(), [200, 201])
  const [first, second, sameSecond] = responses.map(res => res.json())
  assert.notEqual(first.id, second.id)
  assert.equal(second.id, sameSecond.id)
  assert.equal(await readFile(join(dir, `${first.id}.js`), 'utf8'), script('first'))
  assert.equal(await readFile(join(dir, `${second.id}.js`), 'utf8'), script('second'))
})

test('explicit reload uses the existing file and ID and preserves its disabled state', async t => {
  const { dir, engine, app, paste, disable } = await fixture(t)
  const first = await paste('reload-me.js', script('before'))
  assert.equal(first.statusCode, 201, first.body)
  const { id } = first.json()
  await disable(id)
  await writeFile(join(dir, `${id}.js`), script('after'))

  assert.equal(engine.get(id)?.info.version, 'before')
  const response = await app.inject({ method: 'POST', url: `/api/v1/sources/${id}/reload` })
  assert.equal(response.statusCode, 200, response.body)
  assert.equal(response.json().id, id)
  assert.equal(response.json().version, 'after')
  assert.equal(response.json().enabled, false)
  assert.equal(response.json().reused, undefined)
  assert.equal((await app.inject({ method: 'POST', url: '/api/v1/sources/not-installed/reload' })).statusCode, 404)
})

test('an unloaded on-disk source reserves its ID and can be reused without a copy', async t => {
  const { dir, engine, paste } = await fixture(t)
  const installed = script('already-on-disk')
  await writeFile(join(dir, 'existing.js'), installed)
  assert.equal(engine.get('existing'), undefined)

  const distinct = await paste('existing.js', script('new'))
  assert.equal(distinct.statusCode, 201, distinct.body)
  assert.notEqual(distinct.json().id, 'existing')
  assert.equal(await readFile(join(dir, 'existing.js'), 'utf8'), installed)

  const duplicate = await paste('copy.js', installed)
  assert.equal(duplicate.statusCode, 200, duplicate.body)
  assert.equal(duplicate.json().id, 'existing')
  assert.equal(duplicate.json().reused, true)
  assert.equal(engine.get('existing')?.status, 'ready')
  assert.deepEqual((await readdir(dir)).sort(), [`${distinct.json().id}.js`, 'existing.js'].sort())
})

test('hot reload refreshes a changed file but leaves an untouched source running', { timeout: 5000 }, async t => {
  const { dir, engine, paste, disable } = await fixture(t, true)
  await engine.start()
  const first = await paste('untouched.js', script('untouched'))
  const second = await paste('watched.js', script('before-watch'))
  assert.equal(first.statusCode, 201, first.body)
  assert.equal(second.statusCode, 201, second.body)
  const firstId = first.json().id
  const secondId = second.json().id
  await disable(firstId)
  await disable(secondId)
  const originalRecord = engine.get(firstId)

  await writeFile(join(dir, `${secondId}.js`), script('after-watch'))
  while (engine.get(secondId)?.status !== 'ready' || engine.get(secondId)?.info.version !== 'after-watch') {
    await once(engine, 'source:changed', { signal: t.signal })
  }
  assert.equal(engine.get(firstId), originalRecord)
  assert.equal(engine.get(firstId)?.enabled, false)
  assert.equal(engine.get(secondId)?.enabled, false)
})

test('an invalid colliding import leaves the original disk file and live record untouched', async t => {
  const { dir, engine, paste, disable } = await fixture(t)
  await writeFile(join(dir, 'existing.js'), script('legacy'))
  await engine.start()
  await disable('existing')
  const original = engine.get('existing')

  const invalid = await paste('existing.js', 'throw new Error("broken fixture source")')
  assert.equal(invalid.statusCode, 400, invalid.body)
  assert.match(invalid.json().error, /broken fixture source/)
  assert.deepEqual(await readdir(dir), ['existing.js'])
  assert.equal(await readFile(join(dir, 'existing.js'), 'utf8'), script('legacy'))
  assert.equal(engine.get('existing'), original)
  assert.equal(original?.enabled, false)
})
