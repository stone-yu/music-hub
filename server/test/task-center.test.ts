import assert from 'node:assert/strict'
import { once } from 'node:events'
import fs from 'node:fs/promises'
import { createServer, type ServerResponse } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import Fastify from 'fastify'
import YAML from 'yaml'
import type needle from 'needle'

async function until(condition: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 200; i++) {
    if (await condition()) return
    await delay(10)
  }
  assert.fail('expected task state was not recorded')
}

test('Task Center API reports actual download and organize stages with independent scan outcome', async t => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'task-center-'))
  const configPath = path.join(temp, 'config.yaml')
  await fs.mkdir(path.join(temp, 'downloads'))
  const cfg = YAML.parse(await fs.readFile(new URL('../../config.example.yaml', import.meta.url), 'utf8'))
  cfg.download = { ...cfg.download, dir: 'downloads', embedCover: false }
  cfg.scrape = { enabled: true, autoOnDownload: true, targetDir: 'organized' }
  cfg.navidrome = { url: '', user: '', password: '' }
  await fs.writeFile(configPath, YAML.stringify(cfg))
  process.env.CONFIG_PATH = configPath
  process.env.DATA_DIR = temp
  process.env.RO_DB_DIR = path.join(temp, 'db')
  process.env.RO_LOG_LEVEL = 'silent'

  const audio = Buffer.from('synthetic media fixture')
  const streams: ServerResponse[] = []
  const http = createServer((_req, res) => {
    streams.push(res)
    res.writeHead(200, { 'content-length': audio.length, 'content-type': 'audio/mpeg' })
    res.write(audio.subarray(0, 10))
  }).listen(0, '127.0.0.1')
  t.after(() => { http.closeAllConnections(); http.close() })
  await once(http, 'listening')
  const { port } = http.address() as { port: number }

  const { orchestrator } = await import('../src/core/orchestrator/index.js')
  const { downloadQueue } = await import('../src/core/download/queue.js')
  const { downloadRoutes } = await import('../src/routes/download.js')
  const { wireEvents, eventBus } = await import('../src/core/events.js')
  const { taskImageUrl } = await import('../src/core/download/task-view.js')
  const { initDb, taskStore } = await import('../src/core/db/index.js')
  const { scrapeStore } = await import('../src/core/db/scrape.js')
  const { navidromeClient } = await import('../src/core/navidrome/client.js')
  const { scrapeOrchestrator } = await import('../src/core/scrape/orchestrator.js')
  const { library } = await import('../src/core/library/cache.js')
  const db = initDb()
  const app = Fastify()
  await app.register(downloadRoutes)
  t.after(async () => { await app.close(); db.close(); await fs.rm(temp, { recursive: true, force: true }) })
  wireEvents()
  t.mock.method(library, 'refresh', () => {})
  t.mock.method(orchestrator, 'resolveUrl', async (input: { musicInfo: object }) => ({
    result: { url: `http://127.0.0.1:${port}/demo.mp3`, quality: '320k', sourceId: 'alternate',
      sourceName: 'Resolved Audio Provider', musicInfo: input.musicInfo, platform: 'fixture', toggled: true },
    attempts: [],
  }))

  const track = { platform: 'wy', quality: 'flac', musicInfo: { songmid: '1', name: 'fixture', singer: 'artist', img: 'http://p2.music.126.net/album.jpg' } }
  const submit = async (name: string, scrapeTargetId?: string) => {
    const result = await app.inject({ method: 'POST', url: '/api/v1/download', payload: { ...track, musicInfo: { ...track.musicInfo, name }, scrapeTargetId } })
    assert.equal(result.statusCode, 201, result.body)
    return result.json().id as string
  }
  const get = async (id: string) => (await app.inject({ url: `/api/v1/tasks/${id}` })).json()

  await t.test('persisted transfer and tags lead to organization; unconfigured scanner reports failure', async () => {
    const events: string[] = []
    const onScrape = (event: { event: string }) => { if (event.event.startsWith('scrape:')) events.push(event.event) }
    eventBus.on('event', onScrape)
    const stages: string[] = []
    const onDownload = (task: { phases: { download: { reason: string|null }; organize: { tagging: { state: string } } } }) => {
      stages.push(task.phases.organize.tagging.state)
    }
    downloadQueue.on('task:active', onDownload)
    const id = await submit('fixture')
    await until(() => (taskStore.get(id)?.progress ?? 0) > 0)
    const active = await get(id)
    assert.equal(active.actualSource, 'alternate@fixture')
    assert.equal(active.actualSourceName, 'Resolved Audio Provider')
    assert.equal(active.requestedQuality, 'flac')
    assert.equal(active.actualQuality, '320k')
    assert.equal(active.imageUrl, 'https://p2.music.126.net/album.jpg')
    assert.equal(active.scrapeTargetMode, 'selected')
    assert.deepEqual(active.scrapeTarget, { id: null, dir: path.join(temp, 'organized') })
    assert.equal(active.scrapeDirectory, path.join(temp, 'organized'))
    assert.deepEqual(active.phases.download, { state: 'active', progress: Math.floor(10 / audio.length * 100), reason: '正在下载音频' })
    assert.equal(active.phases.organize.state, 'pending')
    streams[0]!.end(audio.subarray(10))
    await until(() => scrapeStore.findByDownloadTask(id)?.status === 'failed')
    const done = await get(id)
    assert.equal(done.phases.download.state, 'completed_with_warnings')
    assert.equal(done.phases.organize.state, 'completed')
    assert.equal(done.phases.organize.tagging.state, 'completed')
    assert.deepEqual(done.phases.scan, { state: 'failed', progress: null, reason: '未配置 Navidrome，无法扫描' })
    assert.equal(done.scrape_status, 'failed')
    const target = scrapeStore.findByDownloadTask(id)!.target_path!
    assert.equal(done.scrapeDirectory, path.join(temp, 'organized', 'artist', 'Unknown'))
    assert.equal(done.scrapeDirectory, path.dirname(target))
    assert.equal(done.scrapeFilePath, target)
    assert.equal(done.scrapeTarget.dir, path.join(temp, 'organized'))
    assert.ok((await fs.readFile(target)).includes(audio))
    assert.equal(scrapeStore.findByDownloadTask(id)?.scan_confirmed_at, null)
    assert.deepEqual(events, ['scrape:started', 'scrape:organized', 'scrape:scanning', 'scrape:failed'])
    assert.ok(stages.includes('active') && stages.includes('completed'))
    const list = (await app.inject({ url: '/api/v1/tasks' })).json().tasks
    assert.deepEqual(list.find((task: { id: string }) => task.id === id), done)
    eventBus.off('event', onScrape)
    downloadQueue.off('task:active', onDownload)
  })

  await t.test('explicit no-directory stays skipped; legacy done is not scan confirmation', async () => {
    const id = await submit('without auto organize', '')
    await until(() => streams.length === 2)
    streams[1]!.end(audio.subarray(10))
    await until(() => taskStore.get(id)?.status === 'completed_with_warnings')
    let view = await get(id)
    assert.equal(view.scrapeTargetMode, 'none')
    assert.equal(view.scrapeTarget, null)
    assert.equal(view.scrapeDirectory, null)
    assert.equal(view.scrape_status, null)
    assert.equal(view.phases.organize.state, 'skipped')
    assert.equal(view.phases.organize.tagging.state, 'completed')
    assert.equal(view.phases.scan.state, 'skipped')
    const row = taskStore.get(id)!
    taskStore.update(id, { task_details: null, music_info: JSON.stringify({ musicInfo: {} }) })
    const scrapeId = await scrapeOrchestrator.enqueueByDownloadTask(id)
    assert.ok(scrapeId)
    await until(() => scrapeStore.get(scrapeId!)?.status === 'failed')
    scrapeStore.update(scrapeId, { status: 'done', error: null })
    view = await get(id)
    assert.equal(view.scrapeTargetMode, 'legacy')
    assert.equal(view.scrapeTarget, null)
    assert.equal(view.scrapeDirectory, path.join(temp, 'organized', 'artist', 'Unknown'))
    assert.equal(view.scrape_status, 'done')
    assert.equal(view.phases.organize.state, 'completed')
    assert.equal(view.phases.scan.state, 'unknown')
  })

  await t.test('confirmed scan transitions to complete; cancellation cannot publish a file', async () => {
    let confirmScan!: () => void
    t.mock.method(navidromeClient, 'startScanAndWait', () => new Promise<void>(resolve => { confirmScan = resolve }))
    const id = await submit('confirmed')
    await until(() => streams.length === 3)
    streams[2]!.end(audio.subarray(10))
    await until(() => scrapeStore.findByDownloadTask(id)?.status === 'scanning')
    assert.equal((await get(id)).phases.scan.state, 'active')
    assert.equal((await get(id)).phases.scan.progress, null)
    confirmScan()
    await until(() => scrapeStore.findByDownloadTask(id)?.status === 'done')
    assert.deepEqual((await get(id)).phases.scan, { state: 'completed', progress: 100, reason: null })
    const canceled = await submit('cancel me', '')
    await until(() => (taskStore.get(canceled)?.progress ?? 0) > 0)
    const closed = once(streams[3]!, 'close')
    assert.equal((await app.inject({ method: 'POST', url: `/api/v1/tasks/${canceled}/cancel` })).statusCode, 200)
    await closed
    await until(async () => !(await fs.readdir(path.join(temp, 'downloads'))).some(name => name.endsWith('.tmp')))
    assert.equal((await get(canceled)).phases.download.state, 'canceled')
    assert.equal((await get(canceled)).filePath, null)
    assert.ok(!(await fs.readdir(path.join(temp, 'downloads'))).some(name => name.startsWith('cancel me')))
  })

  assert.equal(taskImageUrl('javascript:alert(1)'), null)
  assert.equal(taskImageUrl('https://127.0.0.1/art.png'), null)
  assert.equal(taskImageUrl('https://p2.music.126.net.untrusted.test/art.png'), null)
  assert.equal(taskImageUrl('https://token@p2.music.126.net/art.png'), null)
})

test('Navidrome scanner requires successful startup and an explicit idle status before deadline', async () => {
  const { NavidromeClient } = await import('../src/core/navidrome/client.js')
  const makeClient = (start: unknown, statuses: unknown[]) => {
    const request = (async (_method: unknown, url: string) => {
      const result = url.endsWith('/startScan') ? start : statuses.length > 1 ? statuses.shift() : statuses[0]
      return { statusCode: 200, body: { 'subsonic-response': result } }
    }) as unknown as typeof needle
    return new NavidromeClient({ url: 'http://127.0.0.1', user: 'fixture', password: 'fixture' }, request)
  }
  const ok = { status: 'ok' }
  const failed = { status: 'failed' }
  const running = { ...ok, scanStatus: { scanning: true } }
  const idle = { ...ok, scanStatus: { scanning: false } }
  await assert.rejects(makeClient(failed, [idle]).startScanAndWait(50, 1), /未能启动扫描/)
  await assert.rejects(makeClient(ok, [failed]).startScanAndWait(50, 1), /扫描状态不可用/)
  await assert.rejects(makeClient(ok, [ok]).startScanAndWait(50, 1), /扫描状态不可用/)
  await assert.rejects(makeClient(ok, [running]).startScanAndWait(10, 1), /扫描完成超时/)
  await makeClient(ok, [running, idle]).startScanAndWait(100, 1)
})
