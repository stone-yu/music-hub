import { setImmediate } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createMetadataWarmer, selectWarmPaths, type WarmOutcome } from '../src/core/library/metadata-warmer.js'
import { readLibrarySongs } from '../src/core/library/reader.js'

function clock() {
  const jobs: { delay: number; run: () => void }[] = []
  return {
    delays: () => jobs.map(job => job.delay),
    schedule(delay: number, run: () => void) {
      const job = { delay, run }
      jobs.push(job)
      return () => { const i = jobs.indexOf(job); if (i >= 0) jobs.splice(i, 1) }
    },
    async tick() { const job = jobs.shift(); assert.ok(job); job.run(); await setImmediate() },
  }
}

const deferred = <T>() => {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(res => { resolve = res })
  return { promise, resolve }
}

test('only mapped album songs are shortlisted; no library DTO carries a path', async () => {
  const songs = await readLibrarySongs({
    getArtists: async () => [{ id: 'a' }],
    getArtist: async () => ({ artist: { album: [{ id: 'album' }] } }),
    getAlbum: async () => ({ album: { song: [
      { id: '1', path: '/songs//new.flac', created: '2026-11-01' },
      { id: '2', path: '/songs/new.flac', played: '2026-11-01' },
      { id: '3', path: '/songs/old.mp3', played: '2026-07-01' },
      { id: '4', path: '/songs/most-recent.mp3', played: '2026-12-01' },
      { id: '5', path: '/songs/keep.mp3' },
      { id: '6', path: '/songs-other/newest.mp3', created: '2026-12-31' },
      { id: '7', path: '/songs/../external.mp3', created: '2026-12-31' },
      { id: '8', path: '/songs/nested', created: '2026-12-31' },
      { id: '9', path: 'https://example.invalid/songs/latest.flac', created: '2026-12-31' },
      { id: '10', created: '2026-12-31' },
      { id: '', path: '/songs/unknown.mp3', created: '2026-12-31' },
    ] } }),
  })
  const mappings = [{ remoteDir: '/songs', localDir: '/local/music' }, { remoteDir: '/songs/nested', localDir: '/local/nested' }]
  assert.equal(JSON.stringify(songs).includes('.mp3'), false)
  assert.equal(JSON.stringify(songs).includes('.flac'), false)
  assert.deepEqual(selectWarmPaths(songs, mappings, 3), ['/songs/most-recent.mp3', '/songs/new.flac', '/songs/old.mp3'])
  assert.deepEqual(selectWarmPaths(songs, []), [])
})

test('paces one worker, deduplicates the active plan and defers when foreground media is busy', async () => {
  const fake = clock()
  const attempts: string[] = []
  const first = deferred<WarmOutcome>()
  const worker = createMetadataWarmer(async path => {
    attempts.push(path)
    if (attempts.length === 1) return first.promise
    if (attempts.length === 2) return 'busy'
    return 'done'
  }, fake.schedule)

  worker.replace('generation 1', ['a', 'a', 'b'])
  assert.deepEqual(fake.delays(), [2_000])
  await fake.tick()
  assert.deepEqual(attempts, ['a'])
  worker.replace('generation 1', ['a', 'a', 'b'])
  assert.deepEqual(fake.delays(), [])
  first.resolve('done')
  await setImmediate()
  assert.deepEqual(fake.delays(), [500])
  await fake.tick()
  assert.deepEqual(fake.delays(), [2_000])
  await fake.tick()
  assert.deepEqual(attempts, ['a', 'b', 'b'])
  assert.deepEqual(fake.delays(), [])
  await worker.stop()
})

test('replacement invalidates running work before admitting the next generation; shutdown cancels and drains', async () => {
  const fake = clock()
  const jobs: { path: string; signal: AbortSignal; done: ReturnType<typeof deferred<WarmOutcome>> }[] = []
  const worker = createMetadataWarmer((path, signal) => {
    const done = deferred<WarmOutcome>()
    jobs.push({ path, signal, done })
    return done.promise
  }, fake.schedule)

  worker.replace('old', ['old-a', 'old-b'])
  await fake.tick()
  worker.replace('new', ['new-a', 'new-b'])
  assert.equal(jobs[0].signal.aborted, true)
  assert.deepEqual(fake.delays(), [])
  jobs[0].done.resolve('done')
  await setImmediate()
  assert.deepEqual(fake.delays(), [2_000])
  await fake.tick()
  assert.deepEqual(jobs.map(job => job.path), ['old-a', 'new-a'])

  let stopped = false
  const closing = worker.stop().then(() => { stopped = true })
  assert.equal(jobs[1].signal.aborted, true)
  await setImmediate()
  assert.equal(stopped, false)
  jobs[1].done.resolve('done')
  await closing
  worker.replace('late', ['late'])
  assert.deepEqual(fake.delays(), [])
})

test('skips per-file failures and stops the tranche if the media tool is unavailable', async () => {
  const fake = clock()
  const attempts: string[] = []
  const worker = createMetadataWarmer(async path => {
    attempts.push(path)
    if (path === 'bad track') throw new Error('invalid or missing file')
    return 'unavailable'
  }, fake.schedule)
  worker.replace('generation', ['bad track', 'no tool', 'would run next'])
  await fake.tick()
  await fake.tick()
  assert.deepEqual(attempts, ['bad track', 'no tool'])
  assert.deepEqual(fake.delays(), [])
  worker.replace('generation', ['new snapshot'])
  assert.deepEqual(fake.delays(), [2_000])
  await worker.stop()
  assert.deepEqual(fake.delays(), [])
})
