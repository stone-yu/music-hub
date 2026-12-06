import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { readLibrarySongs, type LibraryProgress } from '../src/core/library/reader.js'

test('reader reports actual counts and artist completion, preserving song metadata', async () => {
  const updates: LibraryProgress[] = []
  const songs = await readLibrarySongs({
    getArtists: async () => [{ id: 'a' }, { id: 'b' }],
    getArtist: async id => ({ artist: { name: id, album: [{ id: id + '1', name: 'Album' }] } }),
    getAlbum: async id => ({ album: { coverArt: 'cover', song: [{ id, title: 'Song', suffix: 'mp4', duration: 12, playCount: 3, created: '2026-11-18' }] } }),
  }, progress => updates.push(progress))
  assert.deepEqual(updates[0], { phase: 'artists', processedArtists: 0, totalArtists: 0, songsRead: 0 })
  assert.deepEqual(updates.at(-1), { phase: 'songs', processedArtists: 2, totalArtists: 2, songsRead: 2 })
  assert.ok(updates.some(p => p.processedArtists === 1 && p.songsRead === 1))
  assert.equal(songs[0].artist, 'a')
  assert.equal(songs[0].album, 'Album')
  assert.equal(songs[0].coverArt, 'cover')
  assert.equal(songs[0].suffix, 'mp4')
  assert.equal(songs[0].playCount, 3)
})

test('missing artists/albums still advance traversal, empty library has no fabricated total', async () => {
  const updates: LibraryProgress[] = []
  const source = {
    getArtists: async () => [{ id: 'missing' }, { id: 'empty-album' }],
    getArtist: async id => id === 'missing' ? null : { artist: { album: [{ id: 'empty' }] } },
    getAlbum: async () => null,
  }
  assert.deepEqual(await readLibrarySongs(source, p => updates.push(p)), [])
  assert.equal(updates.at(-1)?.processedArtists, 2)
  assert.equal(updates.at(-1)?.songsRead, 0)
  const empty: LibraryProgress[] = []
  await readLibrarySongs({ ...source, getArtists: async () => [] }, p => empty.push(p))
  assert.equal(empty.at(-1)?.totalArtists, 0)
})

function progressUI() {
  const nodes = new Map<string, any>()
  const $ = (id: string) => {
    if (!nodes.has(id)) nodes.set(id, {
      textContent: '', innerHTML: '', title: '',
      classList: { contains: () => true },
      append(text: string) { this.textContent += text },
    })
    return nodes.get(id)
  }
  let homeLoads = 0
  const responses: any[] = []
  const source = readFileSync(new URL('../../web/app.js', import.meta.url), 'utf8')
  const code = source.split('// ---------- 侧栏：曲库状态 + 个人中心 ----------')[1].split('async function refreshLibrary(')[0]
  const headings = source.slice(source.indexOf('const sectionHeadings'), source.indexOf('const searchPanes'))
    + source.slice(source.indexOf('function renderSectionHeading'), source.indexOf('function updateTopSearch'))
  const context = vm.createContext({ $, currentSection: 'home', document: { createTextNode: (s: string) => s }, fetchJSON: async () => responses.shift(), loadHome: () => { homeLoads++ } })
  vm.runInContext(code + headings, context)
  return { $, responses, run: (s: string) => vm.runInContext(s, context), homeLoads: () => homeLoads }
}

test('sidebar shows real progress and automatically refreshes recommendations after sync', async () => {
  const ui = progressUI()
  ui.responses.push({ connected: true, libraryLoading: true, librarySize: 0, libraryProgress: { phase: 'songs', processedArtists: 140, totalArtists: 334, songsRead: 390 } })
  assert.equal(await ui.run('checkLibraryStatus()'), true)
  assert.match(ui.$('#library-status-state').textContent, /同步中/)
  assert.match(ui.$('#library-status-detail').textContent, /140\/334（41%）· 已读取 390 首/)
  ui.responses.push({ connected: true, libraryLoading: false, librarySize: 900 })
  assert.equal(await ui.run('checkLibraryStatus()'), false)
  assert.equal(ui.$('#section-eyebrow').textContent, 'YOUR PERSONAL LIBRARY')
  assert.equal(ui.$('#section-title').textContent, '我的音乐')
  assert.match(ui.$('#section-description').textContent, /^900 首音乐 · /)
  assert.equal(ui.homeLoads(), 1)
  ui.responses.push({ connected: true, libraryLoading: false, librarySize: 900 })
  await ui.run('checkLibraryStatus()')
  assert.equal(ui.homeLoads(), 1)
})

test('top status describes scan and discovery phases without inventing progress', () => {
  const ui = progressUI()
  assert.match(ui.run('libraryProgressText({phase:"artists"})'), /获取艺术家/)
  assert.match(ui.run('libraryProgressText({phase:"scan"})'), /扫描媒体/)
  assert.doesNotMatch(ui.run('libraryProgressText({phase:"songs"})'), /%/)
})

test('sidebar owns library status and refresh while page heading owns search', () => {
  const html = readFileSync(new URL('../../web/index.html', import.meta.url), 'utf8')
  const footer = html.match(/<footer class="sidebar-footer">[\s\S]*?<\/footer>/)?.[0] ?? ''
  for (const id of ['status-indicator', 'sidebar-library-refresh', 'sidebar-library-scan', 'theme-toggle', 'profile-btn']) {
    assert.ok(footer.includes(`id="${id}"`), `missing sidebar control ${id}`)
  }
  assert.match(html, /<header class="section-heading">[\s\S]*?id="top-search"[\s\S]*?<\/header>/)
  assert.doesNotMatch(html, /class="topbar"|id="(?:lib-refresh|lib-scan|library-status)"|home-library-sync|home-sync-progress/)
})
