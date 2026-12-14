import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import vm from 'node:vm'

function ui() {
  type Node = ReturnType<typeof element>
  function element() {
    const children: any[] = []
    const handlers = new Map<string, Function>()
    const attributes = new Map<string, string>()
    const classes = new Set<string>()
    return {
      open: false, hidden: false, textContent: '', innerHTML: '', offsetHeight: 10, offsetTop: 0,
      value: '', classList: { toggle: (name: string, set: boolean) => set ? classes.add(name) : classes.delete(name), contains: (name: string) => classes.has(name) },
      paused: true, duration: 30, currentTime: 0, videoWidth: 0, volume: 1, muted: false, parentElement: null as any,
      children, attributes, handlers,
      setAttribute: (name: string, value: string) => attributes.set(name, value), removeAttribute: (name: string) => attributes.delete(name),
      addEventListener: (name: string, cb: Function) => handlers.set(name, cb),
      showModal() { this.open = true }, close() { this.open = false; handlers.get('close')?.() },
      append(...nodes: any[]) { for (const node of nodes.flatMap(n => n.fragment ? n.children : [n])) { node.parentElement = this; children.push(node) } },
      replaceChildren(...nodes: any[]) { children.length = 0; this.append(...nodes) },
      focus() {}, scrollTo() {},
    }
  }
  const nodes = new Map<string, Node>()
  const $ = (selector: string) => {
    if (!nodes.has(selector)) nodes.set(selector, element())
    return nodes.get(selector)!
  }
  const audio = $('#global-audio')
  audio.parentElement = element()
  const requests: { url: string; signal: AbortSignal; resolve: (value: unknown) => void; reject: (error: Error) => void }[] = []
  const render = { change: () => {} }
  const context = vm.createContext({
    $, window: { addEventListener() {} }, document: { createElement: element, createDocumentFragment: () => Object.assign(element(), { fragment: true }) },
    AbortController, setTimeout, clearTimeout, matchMedia: () => ({}),
    MutationObserver: class { constructor(callback: () => void) { render.change = callback } observe() {} },
    fetchJSON: (url: string, opts: { signal: AbortSignal }) => new Promise((resolve, reject) => requests.push({ url, signal: opts.signal, resolve, reject })),
    playPrev() {}, playNext() {}, togglePlay() {}, showQueuePanel() {}, toast() {},
    seekPlayback: (time: number) => { audio.currentTime = time }, PLAY_ICON: 'play', PAUSE_ICON: 'pause',
    coverHtml: (url: string) => url, fmtTime: (seconds: number) => `time:${seconds}`,
    playQueue: [
      { kind: 'nav', id: 'one/x', song: { title: 'Library A', lyrics: 'never use this local/inline lyric' }, cover: '/api/v1/navidrome/cover/album' },
      { kind: 'nav', id: 'two', song: { title: 'Library B', artist: 'Band' } },
      { kind: 'net', musicInfo: { name: 'Online', lyric: 'Web original lyrics' } },
    ], playIndex: 0,
  })
  const load = (script: string) => vm.runInContext(readFileSync(new URL(`../../web/${script}`, import.meta.url), 'utf8'), context)
  const choose = (index: number) => { context.playIndex = index; render.change() }
  return { $, audio, requests, load, choose, openLibInfo: (song: any) => context.window.openLibraryTrackInfo(song), click: (id: string) => ($('#' + id) as any).onclick() }
}

test('Web player gets current library lyrics solely from Navidrome; network lyrics stay inline', async () => {
  const { $, audio, requests, load, choose } = ui()
  load('now-playing.js')
  const launch = $('#gp-open-player')
  launch.handlers.get('click')!({ currentTarget: launch })
  assert.equal(requests[0].url, '/api/v1/navidrome/songs/one%2Fx/lyrics')
  assert.equal($('#np-art').innerHTML, '/api/v1/navidrome/cover/album')
  assert.equal($('#np-lyrics').children.length, 0)
  choose(1)
  assert.equal(requests[0].signal.aborted, true)
  assert.equal(requests[1].url, '/api/v1/navidrome/songs/two/lyrics')
  requests[1].resolve({ synced: true, lines: [{ start: 1250, value: 'Timed lyrics' }] })
  requests[0].resolve({ lrc: '[00:01.00]Stale request' })
  await setImmediate()
  const button = $('#np-lyrics').children[0].children[0]
  assert.equal(button.textContent, 'Timed lyrics')
  button.onclick()
  assert.equal(audio.currentTime, 1.25)
  choose(2)
  assert.equal(requests.length, 2)
  assert.equal($('#np-lyrics').children[0].textContent, 'Web original lyrics')
  choose(1)
  requests[2].resolve({ lrc: '[00:02.10]Legacy timed lyrics' })
  await setImmediate()
  assert.equal($('#np-lyrics').children[0].children[0].textContent, 'Legacy timed lyrics')
})

test('Web ordinary information gets Navidrome fields; only explicit scraping opens the local-file API', async () => {
  const { $, requests, load, choose, openLibInfo, click } = ui()
  load('track-info.js')
  click('gp-track-info')
  assert.equal(requests[0].url, '/api/v1/navidrome/songs/one%2Fx')
  openLibInfo({ id: 'two', title: 'Library B' })
  assert.equal(requests[0].signal.aborted, true)
  assert.equal(requests[1].url, '/api/v1/navidrome/songs/two')
  requests[1].resolve({ title: 'Fresh from Navidrome', year: 2026, size: 10000000, duration: 23, bitRate: 500, channels: 2, suffix: 'flac', navidromePath: '/music/b.flac' })
  requests[0].resolve({ title: 'Stale request' })
  await setImmediate()
  assert.equal($('#track-info-heading').textContent, 'Fresh from Navidrome')
  const fields = Object.fromEntries($('#track-info-body').children.flatMap(section => section.children.map(row => row.children.map(col => col.textContent))))
  assert.deepEqual([fields['年份'], fields['大小'], fields['格式'], fields['码率'], fields['声道'], fields['曲库路径']], [2026, '10.00 MB', 'FLAC', '500 kbps', 2, '/music/b.flac'])
  choose(2)
  click('gp-track-info')
  assert.equal(requests.length, 2)
  assert.equal($('#track-info-heading').textContent, 'Online')
  choose(0)
  click('gp-track-scrape')
  assert.equal(requests[2].url, '/api/v1/local-tracks/one%2Fx')
  requests[2].reject(new Error('Fixture has no local mapping'))
  await setImmediate()
  assert.match($('#track-workspace-edit').children[0].textContent, /Fixture has no local mapping/)
})
