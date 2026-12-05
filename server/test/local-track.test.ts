import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  appendFileSync, chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { test, type TestContext } from 'node:test'
import Fastify from 'fastify'
import { createSession, destroySession, SESSION_COOKIE } from '../src/core/auth/index.js'
import { config } from '../src/core/config.js'
import { NavidromeClient } from '../src/core/navidrome/client.js'
import { LocalTrackService, mappedTrackPath, runLocalMedia, type LocalTrackDependencies } from '../src/core/scrape/local-track.js'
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

test('both client metadata routes require an APPKEY even without global auth or with a valid session', async t => {
  const f = fixture(t)
  let mappingReads = 0
  const service = new LocalTrackService({ ...f.setup, getMappings: () => { mappingReads++; return f.setup.getMappings() } })
  const app = await clientApp(t, service)
  const token = createSession()
  t.after(() => destroySession(token))
  for (const enabled of [false, true]) {
    config.auth.enabled = enabled
    for (const [method, url] of [['POST', clientReadUrl], ['PATCH', clientEditUrl]] as const) {
      for (const headers of [{}, { 'x-api-key': 'not-the-key' }, { cookie: `${SESSION_COOKIE}=${token}` }]) {
        const response = await app.inject({ method, url, headers, payload: { path: `${remotePrefix}/${f.songPath}` } })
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
  assert.deepEqual((await readId()).json(), { id: 'song-1', ...initial })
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
  assert.deepEqual((await readId()).json(), { id: 'song-1', ...result })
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
  })
}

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
