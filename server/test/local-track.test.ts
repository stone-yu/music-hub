import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  appendFileSync, chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { test, type TestContext } from 'node:test'
import Fastify from 'fastify'
import Database from 'better-sqlite3'
import sharp from 'sharp'
import { createSession, destroySession, SESSION_COOKIE } from '../src/core/auth/index.js'
import { config } from '../src/core/config.js'
import { createLocalTrackIndex } from '../src/core/db/local-track-index.js'
import { NavidromeClient } from '../src/core/navidrome/client.js'
import { LocalTrackError, LocalTrackService, mappedTrackPath, runLocalMedia, type LocalTrackDependencies } from '../src/core/scrape/local-track.js'
import { registerAuthGuard } from '../src/routes/auth.js'
import { localTrackRoutes } from '../src/routes/local-track.js'

const toolsPresent = ['ffmpeg', 'ffprobe'].every(tool => spawnSync(tool, ['-version'], { stdio: 'ignore' }).status === 0)
const media = { skip: toolsPresent ? false : 'FFmpeg and ffprobe not installed' }
const remotePrefix = '/remote/Music'
const relativePath = 'Mixed Case/曲目'

function command(tool: string, ...args: string[]): string {
  const result = spawnSync(tool, args, { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout
}

function fixture(t: TestContext, ext = 'mp3', opts: { cover?: boolean } = {}) {
  const tmpBase = realpathSync(os.tmpdir())
  const dataRoot = mkdtempSync(path.join(tmpBase, 'music-hub-local-track-test-'))
  t.after(() => {
    assert.equal(path.dirname(dataRoot), tmpBase)
    assert.ok(path.basename(dataRoot).startsWith('music-hub-local-track-test-'))
    rmSync(dataRoot, { recursive: true, force: true })
  })
  const localDir = path.join(dataRoot, 'Library')
  const songPath = `${relativePath}.${ext}`
  const file = path.join(localDir, songPath)
  const parentDir = path.dirname(file)
  mkdirSync(parentDir, { recursive: true })
  const mapping = { localDir, remoteDir: remotePrefix }
  const mappings = [mapping]
  const reported = new Map([['song-1', `${remotePrefix}/${songPath}`]])
  const setup: LocalTrackDependencies = {
    dataRoot,
    getMappings: () => ({ mappings, revision: 'test-connection' }),
    getSongPath: async id => reported.has(id) ? { path: reported.get(id) } : null,
  }
  const generate = () => {
    const cover = opts.cover ? ['-f', 'lavfi', '-i', 'color=c=orange:s=16x16:r=1:d=1', '-map', '0:a', '-map', '1:v',
      '-c:v', 'mjpeg', '-frames:v', '1', '-disposition:v', 'attached_pic', '-metadata:s:v', 'comment=Cover (front)'] : []
    command('ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=404:sample_rate=44100:d=0.5',
      ...cover, '-metadata', 'title=Original', '-metadata', 'artist=Artist', '-metadata', 'track=1/12',
      '-metadata', 'catalogue=Unselected tag', '-metadata', 'lyrics=Original lyrics', file)
  }
  return { setup, dataRoot, localDir, mapping, mappings, reported, songPath, file, parentDir, generate }
}

const ffprobe = (file: string) => JSON.parse(command('ffprobe', '-v', 'error', '-show_format', '-show_streams', '-of', 'json', file))
const hashStream = (file: string, stream: string) => command('ffmpeg', '-v', 'error', '-i', file, '-map', stream, '-c', 'copy', '-f', 'hash', '-')
const expectCode = (code: string) => (err: unknown) => (err as { code?: string }).code === code

test('maps a path only at exact case-preserving prefix boundaries', () => {
  assert.equal(mappedTrackPath('/remote/Music/', '/remote/Music/新建/A Space.MP3'), '新建/A Space.MP3')
  assert.equal(mappedTrackPath('.', './Artist/song.FLAC'), 'Artist/song.FLAC')
  assert.equal(mappedTrackPath('Music/', 'Music/Album/song.mp3'), 'Album/song.mp3')
  assert.equal(mappedTrackPath('/', '/Artist/song.FLAC'), 'Artist/song.FLAC')
  for (const remote of ['/remote/MusicOther/a.mp3', '/remote/music/a.mp3', '/remote/Music/../a.mp3', '/remote/Music/.//a.mp3',
    '/remote/Music/a\0.mp3', '/remote/Music', '/remote/Music/a.mp3/', 'remote/Music/a.mp3', '/remote/Music/artist\\a.mp3']) {
    assert.equal(mappedTrackPath(remotePrefix, remote), null, remote)
  }
  assert.equal(mappedTrackPath('.', '/Artist/song.FLAC'), null)
})

test('does not follow mapped root, subdirectory, or source symlinks', async t => {
  const f = fixture(t)
  const service = new LocalTrackService({ ...f.setup, runMedia: async () => { assert.fail('unsafe path was sent to ffprobe') } })
  const outsideDir = path.join(f.dataRoot, 'Other')
  mkdirSync(outsideDir)
  const rootLink = path.join(f.dataRoot, 'RootLink')
  const childLink = path.join(f.localDir, 'ChildLink')
  symlinkSync(outsideDir, rootLink, 'dir')
  symlinkSync(outsideDir, childLink, 'dir')
  symlinkSync(path.join(outsideDir, 'song.mp3'), f.file)
  await assert.rejects(service.read('song-1'), expectCode('local_track_unavailable'))
  f.reported.set('song-1', `${remotePrefix}/ChildLink/song.mp3`)
  await assert.rejects(service.read('song-1'), expectCode('local_track_unavailable'))
  f.mapping.localDir = rootLink
  await assert.rejects(service.read('song-1'), expectCode('local_track_unavailable'))
  f.mapping.localDir = f.dataRoot
  await assert.rejects(service.read('song-1'), expectCode('local_track_unavailable'))
  f.mappings.length = 0
  await assert.rejects(service.read('song-1'), expectCode('library_not_mapped'))
})

test('metadata resolves the longest component prefix without trying a broader directory', async t => {
  const f = fixture(t)
  const nestedRemote = `${remotePrefix}/Mixed Case`
  const nestedLocal = path.join(f.dataRoot, 'Second Library')
  mkdirSync(nestedLocal)
  f.mappings.push({ remoteDir: nestedRemote, localDir: nestedLocal })
  const nestedFile = path.join(nestedLocal, '曲目.mp3')
  writeFileSync(f.file, 'Broad file')
  writeFileSync(nestedFile, 'Nested file')
  const siblingPath = 'Mixed Case Extra/track.mp3'
  mkdirSync(path.join(f.localDir, 'Mixed Case Extra'))
  writeFileSync(path.join(f.localDir, siblingPath), 'Sibling file')
  f.reported.set('sibling', `${remotePrefix}/${siblingPath}`)
  f.reported.set('missing', `${nestedRemote}/missing.mp3`)
  writeFileSync(path.join(f.parentDir, 'missing.mp3'), 'Misleading broad file')

  const service = new LocalTrackService({ ...f.setup, runMedia: async (_tool, _args, [fd]) => JSON.stringify({
    format: { format_name: 'mp3', tags: { title: readFileSync(fd, 'utf8') } }, streams: [{ codec_type: 'audio' }],
  }) })
  const app = Fastify()
  t.after(() => app.close())
  await app.register(localTrackRoutes, { localTrackService: service })
  for (let i = 0; i < 2; i++) {
    const nested = await app.inject('/api/v1/local-tracks/song-1')
    assert.equal(nested.statusCode, 200)
    assert.equal(nested.json().title, 'Nested file')
    assert.equal(nested.json().path, '曲目.mp3')
    assert.equal(nested.json().localDisplayPath, 'Second Library/曲目.mp3')
    assert.ok(!nested.body.includes(f.dataRoot))
    // Reorder to prove mapping array order doesn't choose the match.
    f.mappings.reverse()
  }
  const sibling = await app.inject('/api/v1/local-tracks/sibling')
  assert.equal(sibling.statusCode, 200)
  assert.equal(sibling.json().title, 'Sibling file')
  assert.equal(sibling.json().path, siblingPath)
  const missing = await app.inject('/api/v1/local-tracks/missing')
  assert.equal(missing.statusCode, 404)
  assert.equal(missing.json().code, 'local_track_unavailable')
  assert.ok(!missing.body.includes(f.dataRoot))
})

const clientReadUrl = '/api/v1/client/metadata/read'
const clientEditUrl = '/api/v1/client/metadata'
const clientCoverUrl = '/api/v1/client/metadata/cover/read'
const clientCapabilitiesUrl = '/api/v1/client/metadata/capabilities'
const testApiKey = 'test-local-track-appkey'

async function clientApp(t: TestContext, service: LocalTrackService, onUpdated?: () => void) {
  const { enabled, apiKey } = config.auth
  config.auth.enabled = false
  config.auth.apiKey = testApiKey
  t.after(() => { Object.assign(config.auth, { enabled, apiKey }) })
  const app = Fastify()
  t.after(() => app.close())
  registerAuthGuard(app)
  await app.register(localTrackRoutes, { localTrackService: service, onUpdated })
  return app
}

test('all client metadata routes require an APPKEY without global auth or with a valid session', async t => {
  const f = fixture(t)
  let mappingReads = 0
  const service = new LocalTrackService({ ...f.setup, getMappings: () => { mappingReads++; return f.setup.getMappings() } })
  const app = await clientApp(t, service)
  const token = createSession()
  t.after(() => destroySession(token))
  for (const enabled of [false, true]) {
    config.auth.enabled = enabled
    for (const [method, url] of [['POST', clientReadUrl], ['PATCH', clientEditUrl], ['POST', clientCoverUrl], ['GET', clientCapabilitiesUrl]] as const) {
      for (const headers of [{}, { 'x-api-key': 'not-the-key' }, { cookie: `${SESSION_COOKIE}=${token}` }]) {
        const response = await app.inject({ method, url, headers, ...(method === 'GET' ? {} : { payload: { path: `${remotePrefix}/${f.songPath}` } }) })
        assert.equal(response.statusCode, 401, response.body)
      }
    }
  }
  config.auth.enabled = false
  config.auth.apiKey = ''
  const unset = await app.inject({ method: 'POST', url: clientReadUrl, headers: { 'x-api-key': testApiKey }, payload: { path: `${remotePrefix}/${f.songPath}` } })
  assert.equal(unset.statusCode, 401)
  assert.equal(mappingReads, 0)
})

test('web metadata failures report the attempted mapped file without exposing it to APPKEY callers', async t => {
  const f = fixture(t)
  const service = new LocalTrackService({ ...f.setup, runMedia: async () => '{"streams":[]}' })
  const app = await clientApp(t, service)
  config.auth.enabled = true
  const token = createSession()
  t.after(() => destroySession(token))
  const webHeaders = { cookie: `${SESSION_COOKIE}=${token}` }
  const keyHeaders = { 'x-api-key': testApiKey }
  const url = '/api/v1/local-tracks/song-1'

  const missing = await app.inject({ url, headers: webHeaders })
  assert.equal(missing.statusCode, 404)
  assert.equal(missing.json().localAttemptPath, f.file)
  writeFileSync(f.file, 'invalid audio fixture')
  const probe = await app.inject({ url, headers: webHeaders })
  assert.equal(probe.statusCode, 422)
  assert.equal(probe.headers['cache-control'], 'no-store')
  assert.equal(probe.json().code, 'probe_failed')
  assert.equal(probe.json().localAttemptPath, f.file)
  const byId = await app.inject({ url, headers: keyHeaders })
  const byPath = await app.inject({ method: 'POST', url: clientReadUrl, headers: keyHeaders, payload: { path: `${remotePrefix}/${f.songPath}` } })
  for (const response of [byId, byPath]) {
    assert.equal(response.statusCode, 422)
    assert.equal(response.json().localAttemptPath, undefined)
    assert.ok(!response.body.includes(f.dataRoot))
  }
  f.mapping.localDir = path.dirname(f.dataRoot)
  assert.equal((await app.inject({ url, headers: webHeaders })).json().localAttemptPath, undefined)
})

test('client metadata validates the whole body before mapping and rejects files outside trusted mappings', async t => {
  const f = fixture(t)
  writeFileSync(f.file, 'must not be probed')
  let mappingReads = 0
  const service = new LocalTrackService({ ...f.setup,
    getMappings: () => { mappingReads++; return f.setup.getMappings() },
    getSongPath: async () => assert.fail('client route must not query Navidrome'),
    runMedia: async () => assert.fail('disallowed file was probed'),
  })
  const app = await clientApp(t, service)
  const headers = { Authorization: `Bearer ${testApiKey}` }
  const song = `${remotePrefix}/${f.songPath}`
  const fingerprint = 'a'.repeat(64)
  for (const invalid of ['', 123, 'x'.repeat(4097), 'https://navidrome.invalid/song.mp3', `${remotePrefix}/../song.mp3`, `${song}/`]) {
    const read = await app.inject({ method: 'POST', url: clientReadUrl, headers, payload: { path: invalid } })
    assert.equal(read.statusCode, 400, read.body)
    assert.equal(read.json().code, 'invalid_metadata')
    const patch = await app.inject({ method: 'PATCH', url: clientEditUrl, headers, payload: { path: invalid, fingerprint, tags: { title: 'No' } } })
    assert.equal(patch.statusCode, 400, patch.body)
    assert.equal(patch.json().code, 'invalid_metadata')
  }
  const extra = await app.inject({ method: 'POST', url: clientReadUrl, headers, payload: { path: song, localPath: f.file } })
  assert.equal(extra.statusCode, 400)
  for (const payload of [{ path: song, fingerprint: 'bad', tags: { title: 'No' } },
    { path: song, fingerprint, tags: { path: f.file } }, { path: song, fingerprint, tags: { title: 'No' }, localPath: f.file }]) {
    const rejected = await app.inject({ method: 'PATCH', url: clientEditUrl, headers, payload })
    assert.equal(rejected.statusCode, 400, rejected.body)
    assert.equal(rejected.json().code, 'invalid_metadata')
  }
  assert.equal(mappingReads, 0)

  const nestedLocal = path.join(f.dataRoot, 'Nested Library')
  mkdirSync(nestedLocal)
  f.mappings.push({ remoteDir: `${remotePrefix}/Mixed Case`, localDir: nestedLocal })
  const link = path.join(f.localDir, 'Link.mp3')
  symlinkSync(f.file, link)
  for (const unavailable of [song, `${remotePrefix}/Link.mp3`, f.file, `${remotePrefix}Other/${f.songPath}`]) {
    const read = await app.inject({ method: 'POST', url: clientReadUrl, headers, payload: { path: unavailable } })
    assert.equal(read.statusCode, 404, read.body)
    assert.equal(read.json().code, 'local_track_unavailable')
    assert.ok(!read.body.includes(f.dataRoot))
    const patch = await app.inject({ method: 'PATCH', url: clientEditUrl, headers, payload: { path: unavailable, fingerprint, tags: { title: 'No' } } })
    assert.equal(patch.statusCode, 404, patch.body)
    assert.equal(patch.json().code, 'local_track_unavailable')
    assert.ok(!patch.body.includes(f.dataRoot))
  }
  assert.equal(readFileSync(f.file, 'utf8'), 'must not be probed')
})

test('client read and PATCH share the ID metadata cache and atomically update the most-specific mapped file', media, async t => {
  const f = fixture(t, 'flac', { cover: true })
  f.generate()
  const nestedLocal = path.join(f.dataRoot, 'Nested Library')
  const nestedFile = path.join(nestedLocal, path.basename(f.file))
  mkdirSync(nestedLocal)
  writeFileSync(nestedFile, readFileSync(f.file))
  f.mappings.push({ remoteDir: `${remotePrefix}/Mixed Case`, localDir: nestedLocal })
  const broad = readFileSync(f.file)
  const inode = statSync(nestedFile).ino
  const audio = hashStream(nestedFile, '0:a')
  const cover = hashStream(nestedFile, '0:v')
  let lookups = 0
  let mediaCalls = 0
  let updates = 0
  const service = new LocalTrackService({ ...f.setup,
    getSongPath: id => { lookups++; return f.setup.getSongPath(id) },
    runMedia: (tool, args, fds) => { mediaCalls++; return runLocalMedia(tool, args, fds) },
  })
  const app = await clientApp(t, service, () => { updates++ })
  const headers = { 'x-api-key': testApiKey }
  const song = `${remotePrefix}/${f.songPath}`
  const readClient = () => app.inject({ method: 'POST', url: clientReadUrl, headers, payload: { path: song } })
  const readId = () => app.inject('/api/v1/local-tracks/song-1')
  const read = await readClient()
  assert.equal(read.statusCode, 200, read.body)
  assert.equal(read.headers['cache-control'], 'no-store')
  const initial = read.json()
  assert.equal(initial.title, 'Original')
  assert.equal(initial.path, path.basename(f.file))
  assert.equal(initial.localDisplayPath, `Nested Library/${path.basename(f.file)}`)
  assert.ok(!Object.hasOwn(initial, 'id'))
  assert.equal(lookups, 0)
  assert.deepEqual((await readId()).json(), { id: 'song-1', hasArtwork: true, ...initial })
  assert.equal(lookups, 1)
  assert.equal(mediaCalls, 1)
  assert.equal(updates, 0)

  const payload = { path: song, fingerprint: initial.fingerprint, tags: { title: 'Client edit', lyrics: null } }
  const patch = await app.inject({ method: 'PATCH', url: clientEditUrl, headers, payload })
  assert.equal(patch.statusCode, 200, patch.body)
  assert.equal(patch.headers['cache-control'], 'no-store')
  const result = patch.json()
  assert.equal(result.title, 'Client edit')
  assert.equal(result.artist, 'Artist')
  assert.equal(result.lyrics, null)
  assert.notEqual(result.fingerprint, initial.fingerprint)
  assert.ok(!Object.hasOwn(result, 'id'))
  assert.equal(lookups, 1)
  assert.equal(updates, 1)
  assert.notEqual(statSync(nestedFile).ino, inode)
  assert.deepEqual(readdirSync(nestedLocal), [path.basename(nestedFile)])
  assert.deepEqual(readFileSync(f.file), broad)
  assert.equal(hashStream(nestedFile, '0:a'), audio)
  assert.equal(hashStream(nestedFile, '0:v'), cover)
  const tags = ffprobe(nestedFile).format.tags
  assert.equal(tags.title, 'Client edit')
  assert.equal(tags.catalogue, 'Unselected tag')

  const callsAfterUpdate = mediaCalls
  const stale = await app.inject({ method: 'PATCH', url: clientEditUrl, headers, payload })
  assert.equal(stale.statusCode, 409, stale.body)
  assert.equal(stale.json().code, 'file_changed')
  assert.deepEqual((await readClient()).json(), result)
  assert.deepEqual((await readId()).json(), { id: 'song-1', hasArtwork: true, ...result })
  assert.equal(mediaCalls, callsAfterUpdate)
  assert.equal(updates, 1)
})

test('rejects a stale PATCH after remapping an unchanged file', async t => {
  const f = fixture(t)
  writeFileSync(f.file, 'Same local file')
  let probes = 0
  const service = new LocalTrackService({ ...f.setup, runMedia: async () => {
    probes++
    return JSON.stringify({ format: { format_name: 'mp3' }, streams: [{ codec_type: 'audio' }] })
  } })
  const app = Fastify()
  t.after(() => app.close())
  await app.register(localTrackRoutes, { localTrackService: service })
  const url = '/api/v1/local-tracks/song-1'
  const original = await app.inject(url)
  assert.equal(original.statusCode, 200)
  assert.equal(original.json().path, f.songPath)
  f.mappings.push({ remoteDir: `${remotePrefix}/Mixed Case`, localDir: f.parentDir })
  const stale = await app.inject({ method: 'PATCH', url: `${url}/metadata`,
    payload: { fingerprint: original.json().fingerprint, tags: { title: 'Do not write' } } })
  assert.equal(stale.statusCode, 409)
  assert.equal(stale.json().code, 'file_changed')
  assert.equal(probes, 1)
  assert.equal(readFileSync(f.file, 'utf8'), 'Same local file')
  const updated = await app.inject(url)
  assert.equal(updated.statusCode, 200)
  assert.equal(updated.json().path, '曲目.mp3')
  assert.equal(updated.json().localDisplayPath, original.json().localDisplayPath)
})

test('rejects duplicate canonical prefixes and duplicate local roots before probing', async t => {
  const f = fixture(t)
  writeFileSync(f.file, 'Do not probe')
  const service = new LocalTrackService({ ...f.setup, runMedia: async () => assert.fail('ambiguous file was probed') })
  f.mappings.push({ remoteDir: `${remotePrefix}//`, localDir: path.join(f.dataRoot, 'Second Library') })
  await assert.rejects(service.read('song-1'), expectCode('local_track_unavailable'))
  f.mappings[1] = { remoteDir: '/remote/Unrelated', localDir: `${f.localDir}${path.sep}` }
  await assert.rejects(service.read('song-1'), expectCode('local_track_unavailable'))
})

test('song path response is independent of local mappings and only returns the requested song path', async t => {
  const rawPath = './Mixed Case/曲目.mp3'
  const unexpected = '/do/not/expose/unrelated.mp3'
  const server = createServer((request, response) => {
    const url = new URL(request.url!, 'http://localhost')
    const id = url.searchParams.get('id')
    assert.equal(url.pathname, '/rest/getSong')
    const song = { id: id === 'mismatched' ? 'different-song' : id, title: 'Not returned',
      path: id === 'present' ? rawPath : id === 'mismatched' ? unexpected : id === 'invalid-path' ? 'https://user:secret@remote.invalid/song?token=secret' : undefined }
    const upstream = id === 'failed' ? { status: 'failed', error: { message: 'upstream-secret' } } : { status: 'ok', song }
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ 'subsonic-response': upstream }))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())))
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const client = new NavidromeClient({ url: `http://127.0.0.1:${address.port}`, user: 'test-user', password: 'test-password' })
  const f = fixture(t)
  f.mappings.length = 0
  const service = new LocalTrackService({ ...f.setup, runMedia: async () => assert.fail('raw path lookup must not probe a local file') })
  const app = Fastify()
  t.after(() => app.close())
  await app.register(localTrackRoutes, { localTrackService: service, getNavidromeClient: () => client })

  const unmapped = await app.inject('/api/v1/local-tracks/present')
  assert.equal(unmapped.statusCode, 409)
  assert.equal(unmapped.json().code, 'library_not_mapped')
  for (const [id, expected] of [['present', rawPath], ['not-reported', null], ['mismatched', null], ['invalid-path', null], ['failed', null]]) {
    const response = await app.inject(`/api/v1/local-tracks/${id}/path`)
    assert.equal(response.statusCode, 200)
    assert.equal(response.headers['cache-control'], 'no-store')
    assert.deepEqual(response.json(), { navidromePath: expected })
  }
  const invalid = await app.inject('/api/v1/local-tracks/%00/path')
  assert.equal(invalid.statusCode, 400)
  assert.equal(invalid.json().code, 'invalid_track_id')
})

test('path lookup rejects an in-flight response from a replaced Navidrome connection', async t => {
  let start!: () => void
  let finish!: () => void
  const started = new Promise<void>(resolve => { start = resolve })
  const finished = new Promise<void>(resolve => { finish = resolve })
  let active = { getSong: async (id: string) => {
    start()
    await finished
    return { id, title: '', artist: '', album: '', path: '/old/song.mp3' }
  } }
  const app = Fastify()
  t.after(() => app.close())
  await app.register(localTrackRoutes, { getNavidromeClient: () => active })
  const pending = app.inject('/api/v1/local-tracks/song-1/path').then(response => response)
  await Promise.race([started, pending])
  active = { getSong: async id => ({ id, title: '', artist: '', album: '', path: '/new/song.mp3' }) }
  finish()
  const stale = await pending
  assert.equal(stale.statusCode, 409)
  assert.equal(stale.json().code, 'file_changed')
  assert.ok(!stale.body.includes('/old/song.mp3'))
  assert.deepEqual((await app.inject('/api/v1/local-tracks/song-1/path')).json(), { navidromePath: '/new/song.mp3' })
})

test('route probes only on demand; a changed stat invalidates the bounded metadata cache', media, async t => {
  const f = fixture(t)
  f.generate()
  let probes = 0
  const service = new LocalTrackService({ ...f.setup, runMedia: (tool, args, fds) => { probes++; return runLocalMedia(tool, args, fds) } })
  const app = Fastify()
  t.after(() => app.close())
  await app.register(localTrackRoutes, { localTrackService: service })
  assert.equal(probes, 0)
  const url = '/api/v1/local-tracks/song-1'
  const response = await app.inject({ method: 'GET', url })
  assert.equal(response.statusCode, 200, response.body)
  assert.equal(response.headers['cache-control'], 'no-store')
  const initial = response.json()
  assert.equal(initial.path, f.songPath)
  assert.equal(initial.title, 'Original')
  assert.equal(initial.size, statSync(f.file).size)
  assert.equal(initial.sampleRate, 44100)
  assert.equal(initial.editable, true)
  assert.equal(probes, 1)
  const cached = await app.inject({ method: 'GET', url })
  assert.deepEqual(cached.json(), initial)
  assert.equal(probes, 1)
  chmodSync(f.file, 0o640)
  const changed = await app.inject({ method: 'GET', url })
  assert.notEqual(changed.json().fingerprint, initial.fingerprint)
  assert.equal(probes, 2)
  const rejected = await app.inject({ method: 'PATCH', url: `${url}/metadata`, payload: { fingerprint: initial.fingerprint, tags: { path: f.file } } })
  assert.equal(rejected.statusCode, 400)
  assert.equal(rejected.json().code, 'invalid_metadata')
  const stale = await app.inject({ method: 'PATCH', url: `${url}/metadata`, payload: { fingerprint: initial.fingerprint, tags: { title: 'Stale' } } })
  assert.equal(stale.statusCode, 409)
  assert.equal(stale.json().code, 'file_changed')
  assert.equal(probes, 2)
})

test('concurrent reads share a probe, retry failures, and do not reuse a changed file', async t => {
  const f = fixture(t)
  writeFileSync(f.file, 'fixture')
  const output = JSON.stringify({ format: { format_name: 'mp3', tags: { title: 'Fixture' } }, streams: [{ codec_type: 'audio', codec_name: 'mp3' }] })
  let probes = 0
  let complete: (value: string) => void = () => assert.fail('probe not started')
  const service = new LocalTrackService({ ...f.setup, runMedia: () => {
    probes++
    return new Promise(resolve => { complete = resolve })
  } })
  const read = () => service.readByPath({ path: `${remotePrefix}/${f.songPath}` })
  const concurrent = Promise.allSettled([read(), read()])
  assert.equal(probes, 1)
  complete('{}')
  for (const result of await concurrent) {
    assert.equal(result.status, 'rejected')
    if (result.status === 'rejected') assert.equal(result.reason.code, 'probe_failed')
  }
  const retry = read()
  assert.equal(probes, 2)
  complete(output)
  const first = await retry
  assert.equal(first.title, 'Fixture')
  assert.equal((await read()).fingerprint, first.fingerprint)
  assert.equal(probes, 2)
  appendFileSync(f.file, ' changed')
  const fresh = read()
  assert.equal(probes, 3)
  complete(output)
  assert.notEqual((await fresh).fingerprint, first.fingerprint)
})

// Build real ID3 frames rather than passing `-metadata lyrics=...`, which
// FFmpeg's MP3 muxer can store as a custom TXXX frame instead of a true USLT.
function withID3Frames(file: string, version: 3 | 4, frames: [string, Buffer][]) {
  const synchsafe = (size: number) => Buffer.from([21, 14, 7, 0].map(shift => (size >> shift) & 127))
  const original = readFileSync(file)
  assert.equal(original.subarray(0, 3).toString(), 'ID3')
  const originalTagLength = original.subarray(6, 10).reduce((size, byte) => (size << 7) | byte, 0)
  const payload = Buffer.concat(frames.map(([type, data]) => {
    const size = version === 4 ? synchsafe(data.length) : Buffer.alloc(4)
    if (version === 3) size.writeUInt32BE(data.length)
    return Buffer.concat([Buffer.from(type), size, Buffer.alloc(2), data])
  }))
  writeFileSync(file, Buffer.concat([Buffer.from([73, 68, 51, version, 0, 0]), synchsafe(payload.length),
    payload, original.subarray(10 + originalTagLength)]))
}

for (const version of [3, 4] as const) {
  test(`reads real ID3v2.${version} USLT on both paths and manages the alias only on explicit lyrics edits`, media, async t => {
    const f = fixture(t)
    f.generate()
    const lyrics = '文件里的歌词\n日本語の歌詞'
    const description = version === 3 ? '' : 'Song-words'
    const frame = version === 3
      ? Buffer.concat([Buffer.from([1]), Buffer.from('zho'), Buffer.from(`\uFEFF${description}\0\uFEFF${lyrics}`, 'utf16le')])
      : Buffer.concat([Buffer.from([3]), Buffer.from(`zho${description}\0${lyrics}`, 'utf8')])
    const alternate = Buffer.concat([Buffer.from([3]), Buffer.from('UNSYNCED_LYRICS\0Alternate text')])
    withID3Frames(f.file, version, [['USLT', frame], ['TXXX', alternate]])
    const tags = ffprobe(f.file).format.tags
    assert.equal(tags[description ? `lyrics-${description}-zho` : 'lyrics-zho'], lyrics)
    const service = new LocalTrackService(f.setup)
    const before = await service.read('song-1')
    assert.equal(before.lyrics, lyrics)
    assert.equal((await service.readByPath({ path: `${remotePrefix}/${f.songPath}` })).lyrics, lyrics)

    const original = readFileSync(f.file)
    await assert.rejects(service.update('song-1', { fingerprint: before.fingerprint, tags: { title: 'Do not lose the native frame' } }), expectCode('metadata_not_preserved'))
    assert.deepEqual(readFileSync(f.file), original)
    const nextLyrics = version === 3 ? null : '显式替换\n第二行'
    await service.update('song-1', { fingerprint: before.fingerprint, tags: { lyrics: nextLyrics } })
    assert.equal((await new LocalTrackService(f.setup).read('song-1')).lyrics, nextLyrics)
    const afterTags = ffprobe(f.file).format.tags ?? {}
    assert.equal(afterTags[description ? `lyrics-${description}-zho` : 'lyrics-zho'], undefined)
    assert.equal(afterTags.UNSYNCED_LYRICS, undefined)
  })
}

for (const key of ['LYRICS', 'UNSYNCEDLYRICS', 'UNSYNCED LYRICS']) {
  test(`reads and clears the ${key} FLAC Vorbis comment`, media, async t => {
    const f = fixture(t, 'flac')
    const lyrics = '[00:01.25] 第一行\n[00:02.50] Second line'
    command('ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', 'sine=d=0.5', '-metadata', `${key}=${lyrics}`,
      '-metadata', 'LYRICIST=Not lyrics', f.file)
    const service = new LocalTrackService(f.setup)
    const before = await service.read('song-1')
    assert.equal(before.lyrics, lyrics)
    assert.equal(before.lyricist, 'Not lyrics')
    await service.update('song-1', { fingerprint: before.fingerprint, tags: { lyrics: null } })
    const after = await new LocalTrackService(f.setup).read('song-1')
    assert.equal(after.lyrics, null)
    assert.equal(after.lyricist, 'Not lyrics')
  })
}

test('does not mistake opaque SYLT frames, lyricist, or a sidecar for file lyrics', media, async t => {
  const f = fixture(t)
  f.generate()
  const timestampedLine = Buffer.concat([Buffer.from([3]), Buffer.from('eng'), Buffer.from([2, 1, 0]),
    Buffer.from('Opaque synced text\0'), Buffer.from([0, 0, 4, 210])])
  withID3Frames(f.file, 4, [['SYLT', timestampedLine], ['TEXT', Buffer.concat([Buffer.from([3]), Buffer.from('Songwriter')])]])
  writeFileSync(`${f.file.slice(0, -4)}.lrc`, '[00:01.00] Not an embedded tag')
  const service = new LocalTrackService(f.setup)
  const before = await service.read('song-1')
  assert.equal(before.lyrics, null)
  assert.equal(before.lyricist, 'Songwriter')
  const original = readFileSync(f.file)
  await assert.rejects(service.update('song-1', { fingerprint: before.fingerprint, tags: { lyrics: 'Do not discard opaque data' } }), expectCode('metadata_not_preserved'))
  assert.deepEqual(readFileSync(f.file), original)
})

test('reads an MP3 with legitimate metadata over the old stdout limit and still enforces a hard cap', media, async t => {
  const f = fixture(t)
  f.generate()
  const tag = (size: number) => Buffer.concat([Buffer.from([3]), Buffer.from('XFREEFORM\0'), Buffer.alloc(size, 'x')])
  const title = Buffer.concat([Buffer.from([3]), Buffer.from('Large tag fixture')])
  withID3Frames(f.file, 4, [['TIT2', title], ['TXXX', tag(2_250_000)]])
  let probes = 0
  const service = new LocalTrackService({ ...f.setup, runMedia(...args) { probes++; return runLocalMedia(...args) } })
  assert.equal((await service.read('song-1')).title, 'Large tag fixture')
  assert.equal((await service.readByPath({ path: `${remotePrefix}/${f.songPath}` })).title, 'Large tag fixture')
  assert.equal(probes, 1)

  withID3Frames(f.file, 4, [['TIT2', title], ['TXXX', tag(4 * 1024 * 1024)]])
  await assert.rejects(service.read('song-1'), { code: 'probe_failed', diagnostic: 'probe_output_too_large' })
})

test('classifies corrupt media and unsupported demuxers without returning FFprobe output', media, async t => {
  const invalid = fixture(t)
  writeFileSync(invalid.file, 'not audio; mock secret')
  await assert.rejects(new LocalTrackService(invalid.setup).read('song-1'), {
    code: 'probe_failed', diagnostic: 'invalid_media',
  })
  const unsupported = fixture(t, 'mka')
  command('ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', 'sine=d=0.5', '-c:a', 'flac', unsupported.file)
  await assert.rejects(new LocalTrackService(unsupported.setup).read('song-1'), {
    code: 'probe_failed', diagnostic: 'unsupported_format',
  })
})

for (const format of ['mp3', 'flac']) {
  test(`explicit ${format} PATCH replaces the same path and keeps unselected tags, audio and cover`, media, async t => {
    const f = fixture(t, format, { cover: true })
    f.generate()
    chmodSync(f.file, 0o640)
    const audio = hashStream(f.file, '0:a')
    const cover = hashStream(f.file, '0:v')
    const inode = statSync(f.file).ino
    const service = new LocalTrackService(f.setup)
    const app = Fastify()
    let completedEdits = 0
    t.after(() => app.close())
    await app.register(localTrackRoutes, { localTrackService: service, onUpdated: () => { completedEdits++ } })
    const url = '/api/v1/local-tracks/song-1'
    const initial = (await app.inject({ method: 'GET', url })).json()
    const title = '显式更新 = -map 0:1'
    assert.equal(completedEdits, 0)
    const result = await app.inject({ method: 'PATCH', url: `${url}/metadata`, payload: { fingerprint: initial.fingerprint, tags: { title, trackNumber: '3', lyrics: '' } } })
    assert.equal(result.statusCode, 200, result.body)
    assert.equal(completedEdits, 1)
    assert.equal(result.json().title, title)
    assert.equal(result.json().artist, 'Artist')
    assert.equal(result.json().lyrics, null)
    assert.notEqual(result.json().fingerprint, initial.fingerprint)
    assert.equal(result.json().path, f.songPath)
    assert.deepEqual(readdirSync(f.parentDir), [path.basename(f.file)])
    assert.notEqual(statSync(f.file).ino, inode)
    assert.equal(statSync(f.file).mode & 0o777, 0o640)
    assert.equal(hashStream(f.file, '0:a'), audio)
    assert.equal(hashStream(f.file, '0:v'), cover)
    const tags = ffprobe(f.file).format.tags
    assert.equal(tags.catalogue, 'Unselected tag')
    assert.equal(tags.track, '3/12')
    assert.deepEqual((await app.inject({ method: 'GET', url })).json(), result.json())
    // Do not let the write service's staged-summary cache stand in for an on-disk read.
    assert.deepEqual(await new LocalTrackService(f.setup).read('song-1'), result.json())
  })
}

function coverImage(parentDir: string, ext: 'jpg' | 'png', color = 'blue', size = '32x24') {
  const file = path.join(parentDir, `test-${color}.${ext}`)
  command('ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', `color=c=${color}:s=${size}:r=1`, '-frames:v', '1', '-threads', '1', file)
  const bytes = readFileSync(file)
  return { mimeType: ext === 'jpg' ? 'image/jpeg' : 'image/png', base64: bytes.toString('base64') }
}

for (const [format, ext] of [['mp3', 'png'], ['flac', 'jpg']] as const) {
  for (const existingArtwork of [false, true]) {
    test(`web ${format} writes ${ext} artwork ${existingArtwork ? 'and selected text' : 'alone'} and a fresh service reads it back`, media, async t => {
      const f = fixture(t, format, { cover: existingArtwork })
      f.generate()
      chmodSync(f.file, 0o640)
      const cover = coverImage(f.dataRoot, ext)
      const before = statSync(f.file)
      const audioHash = hashStream(f.file, '0:a')
      const oldCoverHash = existingArtwork ? hashStream(f.file, '0:v') : null
      let updates = 0
      const app = Fastify()
      t.after(() => app.close())
      await app.register(localTrackRoutes, { localTrackService: new LocalTrackService(f.setup), onUpdated: () => { updates++ } })
      const url = '/api/v1/local-tracks/song-1'
      const first = await app.inject(url)
      assert.equal(first.statusCode, 200, first.body)
      const initial = first.json()
      assert.equal(initial.hasArtwork, existingArtwork)
      const tags = existingArtwork ? { title: 'Updated with cover', lyrics: null } : undefined
      const payload = { fingerprint: initial.fingerprint, ...(tags ? { tags } : {}), cover }
      const saved = await app.inject({ method: 'PATCH', url: `${url}/metadata`, payload })
      assert.equal(saved.statusCode, 200, saved.body)
      const { artworkWritten, ...metadata } = saved.json()
      assert.equal(artworkWritten, true)
      assert.equal(metadata.hasArtwork, true)
      assert.equal(metadata.title, tags?.title ?? initial.title)
      assert.equal(metadata.lyrics, tags ? null : initial.lyrics)
      assert.equal(metadata.artist, initial.artist)
      assert.equal(metadata.trackNumber, initial.trackNumber)
      assert.notEqual(metadata.fingerprint, initial.fingerprint)
      assert.equal(updates, 1)
      assert.notEqual(statSync(f.file).ino, before.ino)
      assert.equal(statSync(f.file).mode, before.mode)
      assert.equal(statSync(f.file).uid, before.uid)
      assert.equal(statSync(f.file).gid, before.gid)
      assert.deepEqual(readdirSync(f.parentDir), [path.basename(f.file)])
      assert.equal(hashStream(f.file, '0:a'), audioHash)
      const actualCoverHash = hashStream(f.file, '0:v')
      const expectedCoverHash = createHash('sha256').update(Buffer.from(cover.base64, 'base64')).digest('hex')
      assert.equal(actualCoverHash.trim(), `SHA256=${expectedCoverHash}`)
      assert.notEqual(actualCoverHash, oldCoverHash)
      const { format: { tags: actualTags }, streams } = ffprobe(f.file)
      assert.equal(actualTags.catalogue, 'Unselected tag')
      assert.equal(actualTags.track, '1/12')
      assert.equal(streams.filter((stream: { disposition: { attached_pic: number } }) => stream.disposition.attached_pic).length, 1)
      assert.equal(streams[1].tags.comment, 'Cover (front)')
      assert.deepEqual((await app.inject(url)).json(), metadata)
      assert.deepEqual(await new LocalTrackService(f.setup).read('song-1'), metadata)
      const stale = await app.inject({ method: 'PATCH', url: `${url}/metadata`, payload })
      assert.equal(stale.statusCode, 409, stale.body)
      await assert.rejects(new LocalTrackService(f.setup).update('song-1', payload), expectCode('file_changed'))
      assert.equal(updates, 1)
    })
  }
}

function id3JpegPicture(type: number, description: string, bytes: Buffer): [string, Buffer] {
  return ['APIC', Buffer.concat([Buffer.from(`\0image/jpeg\0${String.fromCharCode(type)}${description}\0`), bytes])]
}

// Same RGBA PNG bytes as the Harmony cover-only PATCH regression fixture.
const harmonyCover = { mimeType: 'image/png', base64: 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAADklEQVR4nGP4z8DwH4QBEfcD/ePF9e8AAAAASUVORK5CYII=' }

test('APPKEY cover-only PNG replaces an unreadable front image and preserves audio, tags and back art', media, async t => {
  const f = fixture(t)
  f.generate()
  const back = Buffer.from(coverImage(f.dataRoot, 'jpg').base64, 'base64')
  withID3Frames(f.file, 4, [
    ['TIT2', Buffer.from('\x03Original')], ['TRCK', Buffer.from('\x031/12')],
    ['TXXX', Buffer.from('\x03catalogue\0Unselected tag')],
    id3JpegPicture(4, 'Keep back', back),
    id3JpegPicture(3, 'Replace front', Buffer.from([255, 216, 255, 217])),
  ])
  const { format: { tags }, streams } = ffprobe(f.file)
  assert.equal(streams[2].tags.comment, 'Cover (front)')
  assert.equal(streams[2].width, 0)
  assert.equal(streams[2].disposition.attached_pic, 1)
  const audioHash = hashStream(f.file, '0:a')
  const backHash = hashStream(f.file, '0:v:0')
  chmodSync(f.file, 0o640)
  const before = statSync(f.file)
  const service = new LocalTrackService(f.setup)
  let updates = 0
  const app = await clientApp(t, service, () => { updates++ })
  const headers = { 'x-api-key': testApiKey }
  const payload = { path: `${remotePrefix}/${f.songPath}` }
  const initial = await app.inject({ method: 'POST', url: clientReadUrl, headers, payload })
  assert.equal(initial.statusCode, 200, initial.body)
  const fingerprint = initial.json().fingerprint
  const saved = await app.inject({ method: 'PATCH', url: clientEditUrl, headers, payload: { ...payload, fingerprint, cover: harmonyCover } })
  assert.equal(saved.statusCode, 200, saved.body)
  assert.equal(saved.json().artworkWritten, true)
  assert.notEqual(saved.json().fingerprint, fingerprint)
  assert.equal(updates, 1)
  const after = statSync(f.file)
  assert.notEqual(after.ino, before.ino)
  assert.equal(after.mode, before.mode)
  assert.equal(after.uid, before.uid)
  assert.equal(after.gid, before.gid)
  assert.deepEqual(readdirSync(f.parentDir), [path.basename(f.file)])
  const actual = ffprobe(f.file)
  const { encoder: _encoder, ...actualTags } = actual.format.tags
  assert.deepEqual(actualTags, tags)
  assert.equal(hashStream(f.file, '0:a'), audioHash)
  assert.deepEqual(actual.streams[2].tags, streams[1].tags)
  assert.equal(hashStream(f.file, '0:v:1'), backHash)
  const cover = await new LocalTrackService(f.setup).readCoverByPath(payload)
  assert.equal(cover.mimeType, harmonyCover.mimeType)
  assert.deepEqual(cover.bytes, Buffer.from(harmonyCover.base64, 'base64'))
})

test('an unreadable unselected picture still blocks cover-only edits without exposing media output', media, async t => {
  const f = fixture(t)
  f.generate()
  withID3Frames(f.file, 4, [id3JpegPicture(4, 'Sensitive back picture', Buffer.from([255, 216, 255, 217]))])
  const bytes = readFileSync(f.file)
  const before = statSync(f.file)
  const service = new LocalTrackService(f.setup)
  let updates = 0
  const app = await clientApp(t, service, () => { updates++ })
  const { fingerprint } = await service.read('song-1')
  const response = await app.inject({ method: 'PATCH', url: clientEditUrl, headers: { 'x-api-key': testApiKey },
    payload: { path: `${remotePrefix}/${f.songPath}`, fingerprint, cover: harmonyCover } })
  assert.equal(response.statusCode, 422, response.body)
  assert.equal(response.json().code, 'metadata_not_preserved')
  assert.equal(response.json().diagnostic, 'stream_verification_failed')
  assert.doesNotMatch(response.body, /Sensitive back picture|dimensions not set|\/dev\/fd|\/proc\/self\/fd/u)
  assert.equal(statSync(f.file).ino, before.ino)
  assert.deepEqual(readFileSync(f.file), bytes)
  assert.deepEqual(readdirSync(f.parentDir), [path.basename(f.file)])
  assert.equal(updates, 0)
})

test('invalid Web and APPKEY cover payloads never replace the audio file', media, async t => {
  const f = fixture(t, 'flac')
  f.generate()
  const bytes = readFileSync(f.file)
  const service = new LocalTrackService(f.setup)
  const app = await clientApp(t, service)
  const { fingerprint } = await service.read('song-1')
  const url = '/api/v1/local-tracks/song-1/metadata'
  const valid = coverImage(f.dataRoot, 'jpg')
  for (const cover of [{ ...valid, base64: 'ZmFrZQ==' }, { ...valid, mimeType: 'image/svg+xml' }, { ...valid, url: 'https://p2.music.126.net/unused' }]) {
    const response = await app.inject({ method: 'PATCH', url, payload: { fingerprint, cover } })
    assert.equal(response.statusCode, 400)
  }
  const client = await app.inject({ method: 'PATCH', url: clientEditUrl, headers: { 'x-api-key': testApiKey },
    payload: { path: `${remotePrefix}/${f.songPath}`, fingerprint, tags: { title: 'No change' }, cover: { mimeType: 'image/svg+xml', base64: valid.base64 } } })
  assert.equal(client.statusCode, 400)
  assert.deepEqual(readFileSync(f.file), bytes)
})

test('read-only media and hardlinked tracks cannot be edited', media, async t => {
  const f = fixture(t, 'wav')
  f.generate()
  const service = new LocalTrackService(f.setup)
  const initial = await service.read('song-1')
  assert.equal(initial.editable, false)
  await assert.rejects(service.update('song-1', { fingerprint: initial.fingerprint, tags: { title: 'Disallowed' } }), expectCode('format_not_editable'))

  const linked = fixture(t)
  linked.generate()
  linkSync(linked.file, path.join(linked.localDir, 'different-name.mp3'))
  const hardlinkService = new LocalTrackService(linked.setup)
  const hardlink = await hardlinkService.read('song-1')
  assert.equal(hardlink.editable, false)
  await assert.rejects(hardlinkService.update('song-1', { fingerprint: hardlink.fingerprint, tags: { title: 'Disallowed' } }), expectCode('format_not_editable'))
})

test('aborts without replacing files containing native tags not known to round-trip', media, async t => {
  const mp3 = fixture(t)
  mp3.generate()
  const legacyTag = Buffer.alloc(128)
  legacyTag.write('TAGLegacy title')
  appendFileSync(mp3.file, legacyTag)
  const flac = fixture(t, 'flac')
  flac.generate()
  const plainFlac = readFileSync(flac.file)
  assert.equal(plainFlac.readUIntBE(5, 3), 34) // FLAC STREAMINFO payload
  const applicationBlock = Buffer.from([2, 0, 0, 4, 84, 69, 83, 84])
  writeFileSync(flac.file, Buffer.concat([plainFlac.subarray(0, 42), applicationBlock, plainFlac.subarray(42)]))

  for (const f of [mp3, flac]) {
    const service = new LocalTrackService(f.setup)
    const before = readFileSync(f.file)
    const initial = await service.read('song-1')
    await assert.rejects(service.update('song-1', { fingerprint: initial.fingerprint, tags: { title: 'Disallowed' } }), expectCode('metadata_not_preserved'))
    assert.deepEqual(readFileSync(f.file), before)
    assert.deepEqual(readdirSync(f.parentDir), [path.basename(f.file)])
  }
})

test('racing writes or an out-of-band edit leave the source and directory intact', media, async t => {
  const f = fixture(t)
  f.generate()
  f.reported.set('alias', `${remotePrefix}/${f.songPath}`)
  let completedStage!: () => void
  const ready = new Promise<void>(resolve => { completedStage = resolve })
  let releaseStage!: () => void
  const permitted = new Promise<void>(resolve => { releaseStage = resolve })
  const service = new LocalTrackService({ ...f.setup, runMedia: async (tool, args, fds) => {
    const output = await runLocalMedia(tool, args, fds)
    if (tool === 'ffmpeg') { completedStage(); await permitted }
    return output
  } })
  const before = await service.read('song-1')
  const body = { fingerprint: before.fingerprint, tags: { title: 'Cannot overwrite out-of-band edits' } }
  const write = service.update('song-1', body)
  // Ensure the synchronization promise observes any early write failure too.
  await Promise.race([ready, write])
  try {
    await assert.rejects(service.update('alias', body), expectCode('file_changed'))
    await assert.rejects(service.updateByPath({ path: `${remotePrefix}/${f.songPath}`, ...body }), expectCode('file_changed'))
    appendFileSync(f.file, Buffer.from('out-of-band edit'))
  } finally {
    releaseStage()
  }
  const changed = readFileSync(f.file)
  await assert.rejects(write, expectCode('file_changed'))
  assert.deepEqual(readFileSync(f.file), changed)
  assert.deepEqual(readdirSync(f.parentDir), [path.basename(f.file)])
})


test('reopens the SQLite metadata index without media probes and revalidates path and stat', media, async t => {
  const f = fixture(t, 'flac', { cover: true })
  f.generate()
  const dbPath = path.join(f.dataRoot, 'metadata.sqlite')
  let probes = 0
  const runMedia: NonNullable<LocalTrackDependencies['runMedia']> = (tool, args, fds) => {
    if (tool === 'ffprobe') probes++
    return runLocalMedia(tool, args, fds)
  }
  const firstDb = new Database(dbPath)
  const start = new LocalTrackService({ ...f.setup, runMedia, index: createLocalTrackIndex(() => firstDb) })
  assert.equal(probes, 0)
  const before = await start.read('song-1')
  assert.equal(probes, 1)
  firstDb.close()

  const nextDb = new Database(dbPath)
  t.after(() => nextDb.close())
  const restarted = new LocalTrackService({ ...f.setup, runMedia, index: createLocalTrackIndex(() => nextDb),
    getMappings: () => ({ ...f.setup.getMappings(), revision: 'new-process-connection' }),
  })
  assert.equal(probes, 1)
  const body = { path: `${remotePrefix}/${f.songPath}` }
  const { fingerprint, ...after } = await restarted.readByPath(body)
  assert.deepEqual({ ...after, id: before.id, fingerprint: before.fingerprint }, before)
  assert.notEqual(fingerprint, before.fingerprint)
  assert.equal(probes, 1, 'unchanged first read after restart used zero probes')
  const cover = await restarted.readCoverByPath(body)
  assert.equal(cover.mimeType, 'image/jpeg')
  assert.equal(probes, 1, 'cover extraction uses persisted stream selection')
  await assert.rejects(restarted.updateByPath({ ...body, fingerprint: before.fingerprint, tags: { title: 'Stale' } }), expectCode('file_changed'))
  chmodSync(f.file, 0o640)
  const changed = await restarted.readByPath(body)
  assert.notEqual(changed.fingerprint, fingerprint)
  assert.equal(probes, 2, 'stat change invalidates the persisted summary')
  const saved = await restarted.updateByPath({ ...body, fingerprint: changed.fingerprint, tags: { title: 'Indexed save' } })
  assert.equal(probes, 3, 'warm save verifies the staged output without probing the source again')
  const afterSave = new LocalTrackService({ ...f.setup, runMedia, index: createLocalTrackIndex(() => nextDb) })
  assert.equal((await afterSave.readByPath(body)).title, saved.title)
  assert.equal(probes, 3, 'successful save replaces the persisted summary')
  const replacement = path.join(f.localDir, 'replacement.flac')
  writeFileSync(replacement, readFileSync(f.file))
  assert.equal(realpathSync(f.file), f.file)
  rmSync(f.file)
  symlinkSync(replacement, f.file)
  await assert.rejects(restarted.readByPath(body), expectCode('local_track_unavailable'))
  assert.equal(probes, 3)
})

test('background warming shares the persistent verified index with both clients', media, async t => {
  const f = fixture(t, 'flac')
  f.generate()
  const db = new Database(':memory:')
  t.after(() => db.close())
  const index = createLocalTrackIndex(() => db)
  let probes = 0
  const runMedia: NonNullable<LocalTrackDependencies['runMedia']> = (tool, args, fds) => {
    if (tool === 'ffprobe') probes++
    return runLocalMedia(tool, args, fds)
  }
  const remotePath = `${remotePrefix}/${f.songPath}`
  const config = { ...f.setup, runMedia, index }
  const warmer = new LocalTrackService(config)
  const controller = new AbortController()
  assert.equal(await warmer.warmByPath(remotePath, controller.signal), 'done')
  assert.equal(probes, 1)
  const reader = new LocalTrackService(config)
  const web = await reader.read('song-1')
  const client = await reader.readByPath({ path: remotePath })
  assert.equal(web.title, client.title)
  assert.equal(probes, 1, 'both clients reuse the warmed result')
  chmodSync(f.file, 0o640)
  const changed = await reader.readByPath({ path: remotePath })
  assert.notEqual(changed.fingerprint, client.fingerprint)
  assert.equal(probes, 2)
})

test('metadata index replaces the entry for each path and bounds row and payload count', t => {
  const db = new Database(':memory:')
  t.after(() => db.close())
  const index = createLocalTrackIndex(() => db, 2)
  index.put('a', '1', { title: 'one' })
  index.put('b', '2', { title: 'two' })
  index.put('a', '3', { title: 'three' })
  assert.equal(index.get('a', '1'), undefined)
  assert.deepEqual(index.get('b', '2'), { title: 'two' })
  index.put('c', '4', { title: 'four' })
  assert.equal(index.get('b', '2'), undefined)
  assert.deepEqual(index.get('a', '3'), { title: 'three' })
  assert.deepEqual(index.get('c', '4'), { title: 'four' })
  index.put('d', '5', { title: 'x'.repeat(32 * 1024) })
  assert.equal(index.get('d', '5'), undefined)
  db.prepare('UPDATE local_track_metadata_index SET summary = ? WHERE file_key = ?').run('{', 'a')
  assert.equal(index.get('a', '3'), undefined)
})

test('APPKEY can discover capabilities and read and safely replace embedded artwork', media, async t => {
  const f = fixture(t, 'flac')
  f.generate()
  let updated = 0
  const service = new LocalTrackService(f.setup)
  const app = await clientApp(t, service, () => { updated++ })
  const headers = { 'x-api-key': testApiKey }
  const payload = { path: `${remotePrefix}/${f.songPath}` }
  const capabilities = await app.inject({ method: 'GET', url: clientCapabilitiesUrl, headers })
  assert.equal(capabilities.statusCode, 200)
  assert.equal(capabilities.headers['cache-control'], 'no-store')
  const formats = capabilities.json().formats
  assert.ok(formats.flac.readableFields.includes('fileName'))
  assert.ok(formats.mp3.writableFields.includes('isrc'))
  assert.deepEqual(formats.other.writableFields, [])
  assert.equal(formats.other.cover.read, false)
  const read = (url = clientCoverUrl) => app.inject({ method: 'POST', url, headers, payload })
  assert.equal((await read()).json().code, 'cover_unavailable')
  const before = (await read(clientReadUrl)).json()
  assert.equal(before.fileName, path.basename(f.songPath))
  assert.deepEqual(before.capabilities, formats.flac)
  assert.equal(before.hasArtwork, false)
  const cover = coverImage(f.dataRoot, 'png')
  const updatedResult = await app.inject({ method: 'PATCH', url: clientEditUrl, headers, payload: { ...payload, fingerprint: before.fingerprint, cover } })
  assert.equal(updatedResult.statusCode, 200, updatedResult.body)
  assert.equal(updatedResult.json().artworkWritten, true)
  assert.equal(updatedResult.json().hasArtwork, true)
  assert.equal(updated, 1)
  for (const response of [await read(), await app.inject('/api/v1/local-tracks/song-1/cover')]) {
    assert.equal(response.statusCode, 200, response.body)
    assert.equal(response.headers['content-type'], 'image/png')
    assert.equal(response.headers['x-content-type-options'], 'nosniff')
    assert.equal(response.headers['cache-control'], 'no-store')
    assert.deepEqual(response.rawPayload, Buffer.from(cover.base64, 'base64'))
  }
})

function embedCover(file: string, image: string) {
  command('ffmpeg', '-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=404:sample_rate=44100:d=0.3',
    '-i', image, '-map', '0:a', '-map', '1:v:0', '-c:v', 'copy', '-disposition:v', 'attached_pic',
    '-metadata:s:v', 'comment=Cover (front)', file)
}

for (const format of ['mp3', 'flac']) {
  test(`${format} previews embedded PNG above either response limit without changing the file`, media, async t => {
    const f = fixture(t, format)
    const app = await clientApp(t, new LocalTrackService(f.setup))
    const headers = { 'x-api-key': testApiKey, accept: 'image/jpeg, image/png' }
    const payload = { path: `${remotePrefix}/${f.songPath}` }
    const request = () => app.inject({ method: 'POST', url: clientCoverUrl, headers, payload })
    const wide = path.join(f.dataRoot, 'wide.png')
    const heavy = path.join(f.dataRoot, 'heavy.png')
    command('ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=orange:s=4200x32:r=1',
      '-frames:v', '1', '-threads', '1', wide)
    command('ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', 'nullsrc=size=2000x2000,format=rgb24,noise=alls=100:allf=u:all_seed=42',
      '-frames:v', '1', '-threads', '1', heavy)
    assert.ok(statSync(wide).size < 5 * 1024 * 1024)
    assert.ok(statSync(heavy).size > 5 * 1024 * 1024)
    for (const image of [wide, heavy]) {
      embedCover(f.file, image)
      const before = readFileSync(f.file)
      const metadata = await app.inject({ method: 'POST', url: clientReadUrl, headers, payload })
      assert.equal(metadata.json().hasArtwork, true)
      for (const response of [await request(), await app.inject('/api/v1/local-tracks/song-1/cover')]) {
        assert.equal(response.statusCode, 200, response.body)
        assert.equal(response.headers['content-type'], 'image/jpeg')
        assert.equal(response.headers['cache-control'], 'no-store')
        assert.equal(response.headers['x-content-type-options'], 'nosniff')
        assert.ok(response.rawPayload.length <= 5 * 1024 * 1024)
        const { format: actual, width, height } = await sharp(response.rawPayload).metadata()
        assert.equal(actual, 'jpeg')
        assert.ok(width! > 0 && height! > 0 && width! <= 4096 && height! <= 4096)
      }
      assert.deepEqual(readFileSync(f.file), before)
    }
  })
}

test('MP3 GIF artwork becomes a transparent PNG preview even with a v2.0.2 cached summary', media, async t => {
  const f = fixture(t)
  const gif = path.join(f.dataRoot, 'cover.gif')
  await sharp({ create: { width: 32, height: 24, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).gif().toFile(gif)
  embedCover(f.file, gif)
  const streams = ffprobe(f.file).streams
  assert.equal(streams[1].codec_name, 'gif')
  assert.equal(streams[1].disposition.attached_pic, 1)
  const db = new Database(':memory:')
  t.after(() => db.close())
  const index = createLocalTrackIndex(() => db)
  assert.equal((await new LocalTrackService({ ...f.setup, index }).read('song-1')).hasArtwork, true)
  // The previous release recorded that an image exists, but no suitable stream.
  db.exec(`UPDATE local_track_metadata_index SET summary = json_set(json_remove(summary, '$.coverPreviewStream'), '$.coverStream', null)`)
  const app = await clientApp(t, new LocalTrackService({ ...f.setup, index }))
  const response = await app.inject({ method: 'POST', url: clientCoverUrl,
    headers: { 'x-api-key': testApiKey }, payload: { path: `${remotePrefix}/${f.songPath}` } })
  assert.equal(response.statusCode, 200, response.body)
  assert.equal(response.headers['content-type'], 'image/png')
  const image = sharp(response.rawPayload)
  const { format, width, height, hasAlpha } = await image.metadata()
  assert.deepEqual({ format, width, height, hasAlpha }, { format: 'png', width: 32, height: 24, hasAlpha: true })
  assert.equal((await image.raw().toBuffer())[3], 0)
})

test('cover preview rejects inputs beyond the source limits without changing the track', media, async t => {
  const f = fixture(t)
  const wide = path.join(f.dataRoot, 'wide.png')
  command('ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=orange:s=8194x8:r=1',
    '-frames:v', '1', '-threads', '1', wide)
  const heavy = path.join(f.dataRoot, 'heavy.png')
  command('ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', 'nullsrc=size=3200x2400,format=rgb24,noise=alls=100:allf=u:all_seed=42',
    '-frames:v', '1', '-threads', '1', heavy)
  assert.ok(statSync(heavy).size > 16 * 1024 * 1024)
  const app = await clientApp(t, new LocalTrackService(f.setup))
  for (const image of [wide, heavy]) {
    embedCover(f.file, image)
    const before = createHash('sha256').update(readFileSync(f.file)).digest('hex')
    const response = await app.inject({ method: 'POST', url: clientCoverUrl,
      headers: { 'x-api-key': testApiKey }, payload: { path: `${remotePrefix}/${f.songPath}` } })
    assert.equal(response.statusCode, 404, response.body)
    assert.equal(response.json().code, 'cover_unavailable')
    assert.equal(response.headers['cache-control'], 'no-store')
    assert.ok(!response.body.includes(f.file))
    assert.equal(createHash('sha256').update(readFileSync(f.file)).digest('hex'), before)
  }
})

for (const format of ['mp3', 'flac']) {
  test(`${format} expanded fields round-trip and paired totals preserve unselected numbers`, media, async t => {
    const f = fixture(t, format)
    f.generate()
    let probes = 0
    const service = new LocalTrackService({ ...f.setup, runMedia(tool, args, fds) {
      if (tool === 'ffprobe') probes++
      return runLocalMedia(tool, args, fds)
    } })
    const before = await service.read('song-1')
    assert.equal(before.trackNumber, 1)
    assert.equal(before.trackTotal, 12)
    assert.equal(probes, 1)
    const fields = { isrc: 'USAAA2600001', lyricist: '词作者', language: 'zho', copyright: 'Rights', publisher: 'Publisher',
      bpm: 120, compilation: 0, trackTotal: 15, discNumber: 2, discTotal: 3 }
    const writable = new Set<string>(before.capabilities.writableFields)
    for (const field of Object.keys(fields)) assert.ok(writable.has(field), field)
    const saved = await service.update('song-1', { fingerprint: before.fingerprint, tags: fields })
    assert.equal(probes, 2, 'warm verified edit only probes the staged output')
    const fresh = await new LocalTrackService(f.setup).read('song-1')
    for (const [field, expected] of Object.entries(fields)) assert.equal(Reflect.get(fresh, field), expected, field)
    assert.equal(fresh.trackNumber, 1)
    assert.equal(fresh.title, 'Original')
    const cleared = await service.update('song-1', { fingerprint: saved.fingerprint, tags: { discNumber: null, trackTotal: null, compilation: null } })
    assert.equal(cleared.discNumber, null)
    assert.equal(cleared.discTotal, 3)
    assert.equal(cleared.trackTotal, null)
    assert.equal(cleared.trackNumber, 1)
    assert.equal(cleared.compilation, null)
  })

  test('MP3 edits fall back to safe ID3 rewrite when ffmpeg remux fails', media, async t => {
    const f = fixture(t)
    f.generate()
    const cover = coverImage(f.dataRoot, 'jpg')
    let failed = false
    const setup: LocalTrackDependencies = {
      ...f.setup,
      runMedia: async (tool, args, fds) => {
        if (tool === 'ffmpeg' && args.includes('-map_metadata') && !failed) {
          failed = true
          throw new LocalTrackError(422, 'remux_failed', '无法生成仅修改标签的音频文件，未修改原件。')
        }
        return runLocalMedia(tool, args, fds)
      },
    }
    const service = new LocalTrackService(setup)
    const before = await service.read('song-1')
    assert.equal(before.lyrics, 'Original lyrics')
    await service.update('song-1', {
      fingerprint: before.fingerprint,
      tags: { title: 'Fallback Title', artist: 'Fallback Artist', genre: '流行', tags: '通勤必听;流行' },
      cover,
    })
    assert.equal(failed, true)
    const freshService = new LocalTrackService(f.setup)
    const fresh = await freshService.read('song-1')
    assert.equal(fresh.title, 'Fallback Title')
    assert.equal(fresh.artist, 'Fallback Artist')
    assert.equal(fresh.genre, '流行')
    assert.equal(fresh.tags, '通勤必听;流行')
    assert.equal(fresh.lyrics, 'Original lyrics')
    assert.equal(fresh.hasArtwork, true)
    assert.equal(fresh.editable, true)
    assert.equal((await freshService.readCover('song-1')).mimeType, 'image/jpeg')
  })

  test('MP3 tag-only fallback keeps existing artwork untouched', media, async t => {
    const f = fixture(t, 'mp3', { cover: true })
    f.generate()
    const coverHash = hashStream(f.file, '0:v')
    let failed = false
    const setup: LocalTrackDependencies = {
      ...f.setup,
      runMedia: async (tool, args, fds) => {
        if (tool === 'ffmpeg' && args.includes('-map_metadata') && !failed) {
          failed = true
          throw new LocalTrackError(422, 'remux_failed', '无法生成仅修改标签的音频文件，未修改原件。')
        }
        return runLocalMedia(tool, args, fds)
      },
    }
    const service = new LocalTrackService(setup)
    const before = await service.read('song-1')
    await service.update('song-1', {
      fingerprint: before.fingerprint,
      tags: { title: 'Fallback Title', genre: '流行' },
    })
    assert.equal(failed, true)
    const fresh = await new LocalTrackService(f.setup).read('song-1')
    assert.equal(fresh.title, 'Fallback Title')
    assert.equal(fresh.genre, '流行')
    assert.equal(fresh.hasArtwork, true)
    assert.equal(hashStream(f.file, '0:v'), coverHash)
  })
}
