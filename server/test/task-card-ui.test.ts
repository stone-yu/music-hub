import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const source = readFileSync(new URL('../../web/app.js', import.meta.url), 'utf8')
const context = vm.createContext({ escapeHtml: (value: unknown) => String(value).replace(/</g, '&lt;').replace(/"/g, '&quot;'), coverHtml: (url: string) => url, statusLabel: (status: string) => status })
vm.runInContext(source.slice(source.indexOf('function taskCategory'), source.indexOf('function renderTasksInto')), context)
const render = vm.runInContext('taskCardHtml', context)
const category = vm.runInContext('taskCategory', context)
const track = { id: 'track-1', name: '歌曲', singer: '歌手', requestedQuality: '320k' }

test('task card reports real download progress and source without guessing either', () => {
  const pending = { ...track, status: 'active', phases: { download: { state: 'active', progress: null } } }
  const loading = render(pending)
  assert.match(loading, /<progress[^>]*max="100"><\/progress>/)
  assert.match(loading, /等待确认音源.*320 kbps（请求）/)
  const transferring = render({ ...pending, actualSourceName: '六音音源', actualQuality: 'flac', imageUrl: 'https://example.test/song.jpg', phases: { download: { state: 'active', progress: 72 } } })
  assert.match(transferring, /value="72"><\/progress><span>72%/)
  assert.match(transferring, /六音音源 · 无损 FLAC/)
  assert.match(transferring, /https:\/\/example\.test\/song\.jpg/)
})

test('task card distinguishes organization, tag writing and scan states', () => {
  const task = { ...track, status: 'completed', scrapeTarget: { dir: '/app/music/音乐' }, scrapeDirectory: '/app/music/音乐/加木/专辑', scrapeFilePath: '/app/music/音乐/加木/专辑/两 难 - 加木.flac', phases: {
    download: { state: 'completed' },
    organize: { state: 'completed', tagging: { state: 'completed' } },
    scan: { state: 'active' },
  } }
  assert.equal(category(task), 'active')
  const html = render(task)
  assert.match(html, /刮削文件：\/app\/music\/音乐\/加木\/专辑\/两 难 - 加木\.flac<\/p>/)
  assert.match(render({ ...track, status: 'pending', scrapeTarget: { dir: '/app/music/音乐' } }), /刮削文件：尚未生成 · \/app\/music\/音乐<\/p>/)
  assert.match(html, /is-completed[^>]*>.*整理 \/ 标签<small>已完成/)
  assert.match(html, /is-active[^>]*>.*曲库扫描<small>进行中/)
  assert.match(html, /文件标签：已写入/)
  const failed = { ...task, phases: { ...task.phases, scan: { state: 'failed', reason: '扫描连接失败' } } }
  assert.equal(category(failed), 'failed')
  assert.match(render(failed), /扫描连接失败/)
  assert.match(render({ ...track, status: 'completed', scrapeTargetMode: 'none', phases: { organize: { state: 'skipped' } } }), /仅下载，不整理/)
})

test('task center renders music scraper history and per-song tag changes', () => {
  const start = source.indexOf('const SCRAPE_FIELD_LABELS')
  const end = source.indexOf("$('#task-scrape-refresh')")
  assert.ok(start >= 0 && end > start)
  const context = vm.createContext({
    escapeHtml: (value: unknown) => String(value).replace(/</g, '&lt;').replace(/"/g, '&quot;'),
    currentSub: 'all',
  })
  vm.runInContext(source.slice(start, end), context)
  const renderJob = vm.runInContext('taskScrapeCardHtml', context)
  const renderSong = vm.runInContext('scrapeSongHtml', context)
  const html = renderJob({
    id: 'job-1', status: 'done', root: '/music', fields: ['title', 'cover', 'lyrics'],
    total: 1, completed: 1, updated: 1, skipped: 0, failed: 0, createdAt: 1700000000000,
    results: [{
      fileName: 'song.mp3', path: 'Artist/song.mp3', status: 'updated',
      applied: ['title', 'cover'], missing: ['lyrics'],
      changes: [
        { field: 'title', before: '旧标题', after: '新标题' },
        { field: 'cover', before: '无封面', after: '已更新封面' },
      ],
      matched: { platform: 'kw', name: '新标题', singer: '歌手' },
    }],
  })
  assert.match(html, /音乐刮削 · 1 首/)
  assert.match(html, /标题、歌曲图片、歌词/)
  assert.match(html, /查看详情/)
  assert.doesNotMatch(html, /<details/)
  const song = renderSong({
    fileName: 'song.mp3', path: 'Artist/song.mp3', status: 'updated',
    applied: ['title', 'cover'], missing: ['lyrics'],
    changes: [
      { field: 'title', before: '旧标题', after: '新标题' },
      { field: 'cover', before: '无封面', after: '已更新封面' },
    ],
    matched: { platform: 'kw', name: '新标题', singer: '歌手' },
  })
  assert.match(song, /旧标题/)
  assert.match(song, /新标题/)
  assert.match(song, /已更新封面/)
  assert.match(song, /未获取（保留原值）：歌词/)
  assert.match(source, /SCRAPE_DETAIL_PAGE_SIZE/)
  assert.match(source, /task-scrape-pagination/)
  assert.match(source, /data-scrape-page/)
})
