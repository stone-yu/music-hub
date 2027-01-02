import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import {
  createMusicScraperService, MusicScraperError, SCRAPE_TAG_FIELDS,
} from '../src/core/scrape/music-scraper.js'

const WRITABLE = [...SCRAPE_TAG_FIELDS]

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'music-hub-scraper-'))
  const library = path.join(root, 'library')
  mkdirSync(path.join(library, 'Artist', 'Album'), { recursive: true })
  mkdirSync(path.join(library, 'Other'), { recursive: true })
  writeFileSync(path.join(library, 'Artist', 'Album', 'song.mp3'), 'fixture mp3')
  writeFileSync(path.join(library, 'Artist', 'Album', 'cover.txt'), 'ignore me')
  writeFileSync(path.join(library, 'Other', 'song.flac'), 'fixture flac')
  return { root, library, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

function fakeDeps(root: string, library: string, overrides: Record<string, unknown> = {}) {
  const updates: Array<Record<string, unknown>> = []
  const searches: string[] = []
  const metadata = (remotePath: string) => {
    const fileName = remotePath.split('/').at(-1) ?? ''
    return {
      id: 'fixture', path: remotePath, localDisplayPath: `library/${path.basename(remotePath)}`,
      fileName, size: 12, format: remotePath.endsWith('.flac') ? 'flac' : 'mp3', duration: 10,
      bitRate: 128, sampleRate: 44100, channels: 2, bitDepth: 16, editable: true,
      fingerprint: 'a'.repeat(64), hasArtwork: false,
      title: '夜曲', artist: '周杰伦', album: '',
      capabilities: { readableFields: ['title', 'artist', 'album'], writableFields: WRITABLE, cover: { read: true, write: true } },
      ...(remotePath.endsWith('/song.flac') ? { title: '七里香', artist: '周杰伦' } : {}),
    }
  }
  const deps = {
    getMappings: () => ({ mappings: [{ remoteDir: '/music', localDir: library }], revision: 'r1' }),
    localTracks: {
      async readByPath(body: { path: string }) { return metadata(body.path) },
      async readCoverByPath() { return { mimeType: 'image/jpeg', bytes: Buffer.from([0xff, 0xd8, 0xff, 0xd9]) } },
      async updateByPath(body: Record<string, unknown>) {
        updates.push(body)
        const tags = body.tags as Record<string, unknown> | undefined
        return { ...metadata(String(body.path)), ...(tags ?? {}) }
      },
    },
    createCandidateLookup: () => ({
      async search(keyword: string) {
        searches.push(keyword)
        const isFlac = keyword.includes('七里香')
        return { results: [{ platform: 'wy', ok: true, list: [{
          name: isFlac ? '七里香' : '夜曲',
          singer: '周杰伦',
          albumName: isFlac ? '七里香' : '十一月的萧邦',
          img: 'https://p2.music.126.net/cover.jpg',
          candidateId: 'candidate-1',
          coverCandidateId: 'cover-1',
          tags: {
            title: isFlac ? '七里香' : '夜曲', artist: '周杰伦', album: isFlac ? '七里香' : '十一月的萧邦',
            albumArtist: '周杰伦', genre: '流行', date: '2005-11-01', trackNumber: 1,
          },
        }] }] }
      },
      takeCoverUrl(candidateId: string) { return candidateId === 'cover-1' ? 'https://p2.music.126.net/cover.jpg' : undefined },
      async lyrics(candidateId: string) { return candidateId === 'candidate-1' ? { lyrics: '[00:01.00]歌词' } : {} },
    }),
    prepareCover: async () => ({ status: 200, jpeg: Buffer.from([0xff, 0xd8, 0xff, 0xd9]) }),
    musicRoot: root,
    concurrency: 1,
    maxFiles: 20,
    ...overrides,
  }
  return { deps, updates, searches }
}

async function waitForJob(service: ReturnType<typeof createMusicScraperService>, id: string) {
  for (let i = 0; i < 100; i++) {
    const job = service.getJob(id)
    if (!job) throw new Error('job disappeared')
    if (job.status !== 'running') return job
    await delay(10)
  }
  throw new Error('job did not finish')
}

test('music scraper browses mapped directories safely and reports audio counts', async (t) => {
  const f = fixture()
  t.after(f.cleanup)
  const { deps } = fakeDeps(f.root, f.library)
  const service = createMusicScraperService(deps as never)
  const root = await service.browse({})
  assert.equal(root.root, '/music')
  assert.equal(root.path, '')
  assert.equal(root.directories.length, 2)
  assert.equal(root.files.length, 0)
  assert.equal(root.directories.find(item => item.name === 'Artist')?.audioCount, 1)
  assert.equal(root.audioCount, 2)
  const album = await service.browse({ root: '/music', path: 'Artist/Album' })
  assert.equal(album.path, 'Artist/Album')
  assert.equal(album.parent, 'Artist')
  assert.deepEqual(album.files.map(file => file.name), ['song.mp3'])
  assert.equal(album.files[0]?.writable, true)

  symlinkSync(path.join(f.library, 'Other'), path.join(f.library, 'Linked'))
  await assert.rejects(async () => service.browse({ path: 'Linked' }), (error: unknown) =>
    error instanceof MusicScraperError && error.statusCode === 400)
  await assert.rejects(async () => service.browse({ path: '../outside' }), (error: unknown) =>
    error instanceof MusicScraperError && error.statusCode === 400)
})

test('music scraper exposes clear error when no library mapping is configured', async () => {
  const service = createMusicScraperService({
    getMappings: () => ({ mappings: [] }),
  } as never)
  await assert.rejects(async () => service.browse({}), (error: unknown) =>
    error instanceof MusicScraperError && error.statusCode === 409 && /目录映射/.test(error.message))
})

test('music scraper reads current file info and cover by mapping and relative path', async (t) => {
  const f = fixture()
  t.after(f.cleanup)
  const { deps } = fakeDeps(f.root, f.library)
  const service = createMusicScraperService(deps as never)
  const info = await service.fileInfo({ root: '/music', path: 'Artist/Album/song.mp3' })
  assert.equal(info.title, '夜曲')
  assert.equal(info.format, 'mp3')
  const cover = await service.fileCover({ root: '/music', path: 'Artist/Album/song.mp3' })
  assert.equal(cover.mimeType, 'image/jpeg')
  assert.deepEqual([...cover.bytes], [0xff, 0xd8, 0xff, 0xd9])
  await assert.rejects(async () => service.fileInfo({ root: '/music', path: 'Artist/Album/cover.txt' }), /只能查看音频文件/)
  await assert.rejects(async () => service.fileInfo({ root: '/music', path: '../secret.mp3' }), /路径格式无效/)
})

test('music scraper lets current song info be manually edited and saved', async (t) => {
  const f = fixture()
  t.after(f.cleanup)
  const { deps, updates } = fakeDeps(f.root, f.library)
  let notifications = 0
  const service = createMusicScraperService({
    ...deps,
    onUpdated: () => { notifications++ },
  } as never)
  const updated = await service.updateFile({
    root: '/music',
    path: 'Artist/Album/song.mp3',
    fingerprint: 'a'.repeat(64),
    tags: { title: '新标题', album: null, lyrics: '新歌词' },
  })
  assert.equal(notifications, 1)
  assert.equal(updated.title, '新标题')
  assert.equal(updates.length, 1)
  assert.equal(updates[0]?.path, '/music/Artist/Album/song.mp3')
  assert.deepEqual(updates[0]?.tags, { title: '新标题', album: null, lyrics: '新歌词' })
  await assert.rejects(async () => service.updateFile({
    root: '/music', path: 'Artist/Album/song.mp3',
  }), /没有需要保存的修改/)
  await assert.rejects(async () => service.updateFile({
    root: '/music', path: '../secret.mp3', fingerprint: 'a'.repeat(64), tags: { title: 'x' },
  }), /路径格式无效/)
  await assert.rejects(async () => service.updateFile({
    root: '/music', path: 'Artist/Album/cover.txt', fingerprint: 'a'.repeat(64), tags: { title: 'x' },
  }), /只能查看音频文件/)
})

test('music scraper records changed tags and keeps missing values untouched', async (t) => {
  const f = fixture()
  t.after(f.cleanup)
  const { deps, updates } = fakeDeps(f.root, f.library)
  const original = await deps.localTracks.readByPath({ path: '/music/Artist/Album/song.mp3' })
  const service = createMusicScraperService({
    ...deps,
    localTracks: {
      async readByPath() {
        return { ...original, title: '夜曲', artist: '周杰伦', album: '旧专辑', genre: '原有流派', lyrics: '原有歌词', hasArtwork: true }
      },
      async updateByPath(body: Record<string, unknown>) {
        updates.push(body)
        return { ...original, ...(body.tags as Record<string, unknown> | undefined ?? {}) }
      },
    },
    createCandidateLookup: () => ({
      async search() {
        return { results: [{ platform: 'kw', ok: true, list: [{
          name: '夜曲', singer: '周杰伦', albumName: '十一月的萧邦',
        }] }] }
      },
      takeCoverUrl() { return undefined },
      async lyrics() { return {} },
    }),
  } as never)
  const created = service.createJob({
    root: '/music',
    files: ['Artist/Album/song.mp3'],
    fields: ['cover', 'lyrics', 'album', 'artist', 'title', 'genre'],
  })
  const job = await waitForJob(service, created.id)
  assert.equal(job.status, 'done')
  assert.equal(job.updated, 1)
  const result = job.results[0]!
  assert.deepEqual(result.changes, [{ field: 'album', before: '旧专辑', after: '十一月的萧邦' }])
  assert.ok(result.missing.includes('cover'))
  assert.ok(result.missing.includes('lyrics'))
  assert.ok(result.missing.includes('genre'))
  const update = updates[0] as { tags?: Record<string, unknown>; cover?: unknown; path: string }
  assert.equal(update.path, '/music/Artist/Album/song.mp3')
  assert.equal(update.tags?.album, '十一月的萧邦')
  assert.equal(update.tags?.title, '夜曲')
  assert.equal(update.tags?.genre, undefined)
  assert.equal(update.tags?.lyrics, undefined)
  assert.equal(update.cover, undefined)
})

test('music scraper enriches missing genre from the matching QQ candidate detail', async (t) => {
  const f = fixture()
  t.after(f.cleanup)
  const { deps, updates } = fakeDeps(f.root, f.library)
  const genreCalls: string[] = []
  const service = createMusicScraperService({
    ...deps,
    createCandidateLookup: () => ({
      async search() {
        return { results: [
          { platform: 'kw', ok: true, list: [{ name: '夜曲', singer: '周杰伦', albumName: '十一月的萧邦' }] },
          { platform: 'tx', ok: true, list: [{
            name: '夜曲', singer: '周杰伦', albumName: '十一月的萧邦', candidateId: 'tx-candidate',
          }] },
        ] }
      },
      takeCoverUrl() { return undefined },
      async lyrics() { return {} },
      async genre(candidateId: string) {
        genreCalls.push(candidateId)
        return candidateId === 'tx-candidate' ? { genre: 'Pop' } : {}
      },
    }),
  } as never)
  const created = service.createJob({
    root: '/music',
    files: ['Artist/Album/song.mp3'],
    fields: ['album', 'genre'],
  })
  const job = await waitForJob(service, created.id)
  assert.equal(job.status, 'done')
  assert.deepEqual(genreCalls, ['tx-candidate'])
  const result = job.results[0]!
  assert.ok(result.applied.includes('genre'))
  assert.equal(result.missing.includes('genre'), false)
  assert.deepEqual(result.changes.find(change => change.field === 'genre'), {
    field: 'genre', before: null, after: 'Pop',
  })
  const tags = updates[0]?.tags as Record<string, unknown>
  assert.equal(tags.genre, 'Pop')
  assert.equal(tags.album, '十一月的萧邦')
})

test('music scraper merges batch custom tags and preserves existing tags', async (t) => {
  const f = fixture()
  t.after(f.cleanup)
  const { deps, updates } = fakeDeps(f.root, f.library)
  const original = await deps.localTracks.readByPath({ path: '/music/Artist/Album/song.mp3' })
  const service = createMusicScraperService({
    ...deps,
    localTracks: {
      async readByPath() {
        return { ...original, title: '夜曲', artist: '周杰伦', tags: '原标签;通勤必听' }
      },
      async updateByPath(body: Record<string, unknown>) {
        updates.push(body)
        return { ...original, ...(body.tags as Record<string, unknown> | undefined ?? {}) }
      },
    },
  } as never)
  const created = service.createJob({
    root: '/music',
    files: ['Artist/Album/song.mp3'],
    fields: ['title'],
    customTags: '通勤必听;夜晚, 华语',
  })
  const job = await waitForJob(service, created.id)
  assert.equal(job.status, 'done')
  assert.ok(job.fields.includes('tags'))
  const result = job.results[0]!
  assert.ok(result.applied.includes('tags'))
  assert.deepEqual(result.changes.find(change => change.field === 'tags'), {
    field: 'tags', before: '原标签;通勤必听', after: '原标签;通勤必听;夜晚;华语',
  })
  const tags = updates[0]?.tags as Record<string, unknown>
  assert.equal(tags.tags, '原标签;通勤必听;夜晚;华语')
  assert.equal(tags.title, '夜曲')
})

test('music scraper persists job history for the Task Center', async (t) => {
  const f = fixture()
  t.after(f.cleanup)
  const { deps } = fakeDeps(f.root, f.library)
  const saved = new Map<string, ReturnType<typeof structuredClone>>()
  const jobStore = {
    save(job: { id: string }) { saved.set(job.id, structuredClone(job)) },
    get(id: string) { return saved.get(id) },
    list(limit = 100) {
      return [...saved.values()].sort((a, b) => b.createdAt - a.createdAt).slice(0, limit)
    },
  }
  const service = createMusicScraperService({ ...deps, jobStore } as never)
  const created = service.createJob({
    root: '/music',
    files: ['Artist/Album/song.mp3'],
    fields: ['title', 'album', 'cover'],
  })
  const job = await waitForJob(service, created.id)
  const stored = saved.get(created.id)!
  assert.equal(stored.status, 'done')
  assert.equal(stored.results[0].status, 'updated')
  assert.ok(Array.isArray(stored.results[0].changes))
  assert.equal(service.listJobs()[0]?.id, created.id)

  const reloaded = createMusicScraperService({ ...deps, jobStore } as never)
  assert.equal(reloaded.getJob(created.id)?.updated, 1)
  assert.equal(reloaded.listJobs(10)[0]?.id, created.id)
  assert.equal(job.id, created.id)
})

test('music scraper auto-matches candidates and writes selected fields, cover and lyrics', async (t) => {
  const f = fixture()
  t.after(f.cleanup)
  const { deps, updates, searches } = fakeDeps(f.root, f.library)
  const service = createMusicScraperService(deps as never)
  const created = service.createJob({
    root: '/music',
    files: ['Artist/Album/song.mp3'],
    fields: ['cover', 'lyrics', 'album', 'artist', 'genre', 'tags'],
  })
  assert.equal(created.status, 'running')
  const job = await waitForJob(service, created.id)
  assert.equal(job.status, 'done')
  assert.equal(job.total, 1)
  assert.equal(job.updated, 1)
  assert.equal(job.failed, 0)
  assert.equal(job.results[0]?.status, 'updated')
  assert.ok(job.results[0]?.applied.includes('cover'))
  assert.ok(job.results[0]?.applied.includes('lyrics'))
  assert.ok(job.results[0]?.applied.includes('album'))
  assert.ok(job.results[0]?.applied.includes('artist'))
  assert.ok(job.results[0]?.applied.includes('genre'))
  assert.ok(searches[0]?.includes('夜曲'))
  assert.equal(updates.length, 1)
  const update = updates[0]!
  assert.equal(update.path, '/music/Artist/Album/song.mp3')
  assert.equal(update.fingerprint, 'a'.repeat(64))
  const tags = update.tags as Record<string, unknown>
  assert.equal(tags.album, '十一月的萧邦')
  assert.equal(tags.artist, '周杰伦')
  assert.equal(tags.genre, '流行')
  assert.equal(tags.lyrics, '[00:01.00]歌词')
  const cover = update.cover as { mimeType: string; base64: string }
  assert.equal(cover.mimeType, 'image/jpeg')
  assert.equal(Buffer.from(cover.base64, 'base64').toString('hex'), 'ffd8ffd9')
})

test('music scraper expands selected directories and ignores non-audio files', async (t) => {
  const f = fixture()
  t.after(f.cleanup)
  const { deps } = fakeDeps(f.root, f.library)
  const service = createMusicScraperService(deps as never)
  const created = service.createJob({
    root: '/music',
    directories: ['Artist/Album', 'Other'],
    fields: ['title', 'artist'],
  })
  const job = await waitForJob(service, created.id)
  assert.equal(job.status, 'done')
  assert.equal(job.total, 2)
  assert.equal(job.updated, 2)
  assert.deepEqual(job.results.map(item => item.path), ['Artist/Album/song.mp3', 'Other/song.flac'])
})

test('music scraper skips unmatched or read-only files and validates job input', async (t) => {
  const f = fixture()
  t.after(f.cleanup)
  const base = fakeDeps(f.root, f.library)
  const noMatch = createMusicScraperService({
    ...base.deps,
    createCandidateLookup: () => ({
      async search() { return { results: [] } },
      takeCoverUrl() { return undefined },
      async lyrics() { return {} },
    }),
  } as never)
  const created = noMatch.createJob({ root: '/music', files: ['Artist/Album/song.mp3'], fields: ['album'] })
  const skipped = await waitForJob(noMatch, created.id)
  assert.equal(skipped.status, 'done')
  assert.equal(skipped.skipped, 1)
  assert.equal(skipped.results[0]?.status, 'skipped')
  assert.match(skipped.results[0]?.error ?? '', /未找到匹配/)

  const readOnly = createMusicScraperService({
    ...base.deps,
    localTracks: {
      async readByPath() { return { ...await base.deps.localTracks.readByPath({ path: '/music/Artist/Album/song.mp3' }), editable: false } },
      async updateByPath() { throw new Error('should not write read-only file') },
    },
  } as never)
  const roJob = readOnly.createJob({ root: '/music', files: ['Artist/Album/song.mp3'], fields: ['album'] })
  const ro = await waitForJob(readOnly, roJob.id)
  assert.equal(ro.skipped, 1)
  assert.match(ro.results[0]?.error ?? '', /不支持安全写回/)

  assert.throws(() => noMatch.createJob({ root: '/music', files: ['../secret.mp3'], fields: ['album'] }), /路径格式无效/)
  assert.throws(() => noMatch.createJob({ root: '/music', files: ['Artist/Album/song.mp3'], fields: [] }), /请选择要刮削的内容/)
  assert.throws(() => noMatch.createJob({ root: '/music', files: ['Artist/Album/cover.txt'], fields: ['album'] }), /只能选择音频文件/)
  assert.throws(() => noMatch.getJob('bad-id'), /任务 ID 无效/)
})
