'use strict'

const $ = (sel) => document.querySelector(sel)
const $$ = (sel) => Array.from(document.querySelectorAll(sel))

const state = {
  results: [],       // 扁平化的歌曲列表（含 platform）
  selected: new Set(), // 批量下载选中项 key
  selectedForCreate: new Set(), // 创建歌单选中项（已匹配歌曲的 rowKey）
  matchMap: new Map(), // rowKey → 匹配结果（matched/libId/isFuzzy）
  createMap: new Map(), // rowKey → {libId,title,artist} 已匹配歌曲信息（创建球用）
  createCtx: { name: '', cover: '', desc: '' }, // 创建歌单默认名/图/描述（网络歌单详情带过来，单曲搜索页为空）
  quality: 'flac',
}

const PLATFORM_NAME = { kw: '酷我', kg: '酷狗', tx: 'QQ音乐', wy: '网易云', mg: '咪咕' }
const QUALITIES = [
  { v: 'flac24bit', label: 'Hi-Res 无损', desc: 'flac24bit 最高音质' },
  { v: 'flac', label: '无损 FLAC', desc: 'flac 高保真' },
  { v: '320k', label: '高品 320k', desc: '320kbps MP3' },
  { v: '128k', label: '标准 128k', desc: '128kbps MP3' },
]
// Choose both quality and the post-download destination.
async function pickQuality(musicInfo, { batchCount = 0 } = {}) {
  if (!$('#quality-modal').hidden) { toast('请先完成当前下载选择'); return null }
  const settingsRequest = fetchJSON('/api/v1/settings').then(s => ({ scrape: s.scrape }), error => ({ error }))
  // 从 musicInfo.types 取各音质大小；为空时（如热榜歌曲）实时搜该平台补全
  let typeMap = {}
  if (musicInfo?.types?.length) {
    musicInfo.types.forEach((t) => { typeMap[t.type] = t.size })
  } else if (musicInfo?.name && musicInfo?.source) {
    try {
      const kw = `${musicInfo.name} ${musicInfo.singer || ''}`.trim()
      const r = await fetchJSON(`/api/v1/search?keyword=${encodeURIComponent(kw)}&platform=${encodeURIComponent(musicInfo.source)}&page=1`)
      const first = (r.list || [])[0]
      if (first?.types?.length) {
        first.types.forEach((t) => { typeMap[t.type] = t.size })
        // 回填到 musicInfo 供后续下载用
        musicInfo.types = first.types
        musicInfo._types = first._types
      }
    } catch { /* 查询失败按未知处理 */ }
  }
  if (musicInfo?._types) Object.entries(musicInfo._types).forEach(([k, v]) => { if (v?.size && !typeMap[k]) typeMap[k] = v.size })

  const { scrape, error } = await settingsRequest
  if (!$('#quality-modal').hidden) { toast('请先完成当前下载选择'); return null }
  if (error) { toast(`无法读取下载设置：${error.message}`); return null }
  const target = $('#quality-target')
  target.replaceChildren(new Option('不整理，仅下载', ''))
  if (scrape?.enabled) {
    for (const item of scrape.targetDirs || []) target.add(new Option(`${item.name} · ${item.dir}`, item.id))
    if (scrape.autoOnDownload && scrape.targetDir && !scrape.defaultTargetId) {
      const legacy = new Option(`默认目录 · ${scrape.targetDir}`, '')
      legacy.dataset.legacy = 'true'; target.add(legacy)
    }
  }
  if (scrape?.enabled && scrape.autoOnDownload && scrape.defaultTargetId) target.value = scrape.defaultTargetId
  else if (target.lastElementChild.dataset.legacy) target.selectedIndex = target.options.length - 1
  return new Promise((resolve) => {
    const modal = $('#quality-modal')
    modal.querySelector('.quality-modal-head b').textContent = batchCount ? `选择下载音质（${batchCount} 首统一设置）` : '选择下载音质'
    const list = $('#quality-modal-list')
    list.innerHTML = QUALITIES.map((q) => {
      const size = typeMap[q.v]
      const sizeHtml = batchCount ? `<div class="q-size">统一音质，实际可用性以音源为准</div>` : size ? `<div class="q-size">${escapeHtml(String(size))}</div>` : `<div class="q-size">未知大小</div>`
      return `<div class="quality-row" data-q="${q.v}">
        <div class="q-label"><div class="q-name">${escapeHtml(q.label)}</div>${sizeHtml}</div>
        <button class="q-dl">下载</button>
      </div>`
    }).join('')
    modal.hidden = false
    const close = (val) => { modal.hidden = true; resolve(val) }
    $('#quality-modal-close').onclick = () => close(null)
    modal.onclick = (e) => { if (e.target === modal) close(null) }
    list.querySelectorAll('.quality-row').forEach((row) => {
      row.querySelector('.q-dl').onclick = () => close({ quality: row.dataset.q, scrapeTargetId: target.selectedOptions[0]?.dataset.legacy ? undefined : target.value })
    })
  })
}

function toast(msg) {
  const el = $('#toast')
  el.textContent = msg
  el.hidden = false
  clearTimeout(toast._t)
  toast._t = setTimeout(() => { el.hidden = true }, 2600)
}

function rowKey(item) {
  return `${item.platform}:${item.songmid}`
}
// Stable, title-based placeholders matching the native artwork treatment.
function fallbackArt(title = '', className = '', playlist = false, hide = false) {
  const tone = [...String(title)].reduce((n, ch) => (n + ch.codePointAt(0)) % 5, 0)
  const drawing = playlist ? '<path d="M3 6h13M3 10h13M3 14h9M16 18V9l5-1"/><circle cx="14" cy="18" r="2"/>' : '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="2"/><path d="M6 12a6 6 0 0 1 6-6m6 6a6 6 0 0 1-6 6"/>'
  return `<span aria-hidden="true" class="fallback-art tone-${tone} ${className}"${hide ? ' hidden' : ''}><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round">${drawing}</svg></span>`
}
function coverHtml(img, title = '', imgClass = 'song-card-cover', placeholder = 'song-card-icon', playlist = false) {
  const image = img ? `<img class="${imgClass}" src="${escapeHtml(img)}" loading="lazy" alt="" onerror="this.hidden=true;this.nextElementSibling.hidden=false">` : ''
  return image + fallbackArt(title, placeholder, playlist, !!img)
}

// ---------- 菜单分组折叠 ----------
function initMenuGroups() {
  $$('.menu-group').forEach((g) => {
    const key = `menu-group:${g.dataset.group}`
    const head = g.querySelector('.menu-group-head')
    // 恢复折叠状态（默认展开）
    if (localStorage.getItem(key) === '1') g.classList.add('collapsed')
    head.addEventListener('click', () => {
      g.classList.toggle('collapsed')
      localStorage.setItem(key, g.classList.contains('collapsed') ? '1' : '0')
    })
  })
}

// ---------- 主题切换（亮色/暗色）----------
function initTheme() {
  const saved = localStorage.getItem('theme') || 'light'
  applyTheme(saved)
  $('#theme-toggle').addEventListener('click', () => {
    const cur = document.documentElement.getAttribute('data-theme') || 'light'
    applyTheme(cur === 'light' ? 'dark' : 'light')
  })
}
function applyTheme(t) {
  document.documentElement.setAttribute('data-theme', t === 'dark' ? 'dark' : 'light')
  localStorage.setItem('theme', t)
  const btn = $('#theme-toggle')
  if (!btn) return
  // 暗色显示太阳(点切回亮)，亮色显示月亮(点切到暗)
  const sun = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41"/></svg>'
  const moon = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>'
  btn.innerHTML = t === 'dark' ? sun : moon
}

// ---------- 侧栏：曲库状态 + 个人中心 ----------
let lastLibraryStatus = null
function libraryProgressText(progress) {
  if (!progress || progress.phase === 'artists') return '正在获取艺术家列表…'
  if (progress.phase === 'scan') return 'Navidrome 正在扫描媒体文件…'
  const done = Number(progress.processedArtists) || 0
  const total = Number(progress.totalArtists) || 0
  const songs = Number(progress.songsRead) || 0
  if (!total) return '正在整理曲库…'
  return `艺术家 ${done}/${total}（${Math.floor(done / total * 100)}%）· 已读取 ${songs} 首`
}
function renderLibraryStatus(label, state, detail = '') {
  const indicator = $('#status-indicator'), summary = $('#library-status-state'), extra = $('#library-status-detail')
  summary.className = state
  if (summary.textContent !== label) summary.textContent = label
  if (extra.textContent !== detail) extra.textContent = detail
  indicator.title = [label, detail].filter(Boolean).join(' · ')
}
async function checkLibraryStatus() {
  try {
    const d = await fetchJSON('/api/v1/navidrome/status')
    if (d.connected) {
      renderLibraryStatus(d.libraryLoading ? '● 同步中' : '● 已连接', 'ok', d.libraryLoading
        ? libraryProgressText(d.libraryProgress) : `${d.librarySize} 首音乐`)
    } else renderLibraryStatus('● 未连接', 'err')
    const finished = lastLibraryStatus?.libraryLoading && !d.libraryLoading
    lastLibraryStatus = d
    if (currentSection === 'home') renderSectionHeading('home')
    if (finished && $('#view-home')?.classList.contains('active')) loadHome()
    return !!d.libraryLoading
  } catch {
    renderLibraryStatus('● 网络错误', 'err')
    return false
  }
}
async function refreshLibrary(scan = false) {
  const refresh = $('#sidebar-library-refresh'), scanButton = $('#sidebar-library-scan'), icon = $('#libraryRefreshIcon')
  if (refresh.disabled) return
  refresh.disabled = scanButton.disabled = true
  icon.classList.add('spin')
  try {
    await fetchJSON('/api/v1/navidrome/library/refresh' + (scan ? '?scan_first=true' : ''), { method: 'POST' })
    toast(scan ? '已请求扫描并刷新曲库' : '已请求刷新曲库')
    await checkLibraryStatus()
  } catch (err) { toast(err.message) }
  finally {
    icon.classList.remove('spin')
    refresh.disabled = scanButton.disabled = false
  }
}
function initProfileMenu() {
  const btn = $('#profile-btn')
  const menu = $('#profile-menu')
  const setOpen = (open, focus = false) => {
    menu.classList.toggle('show', open)
    btn.setAttribute('aria-expanded', String(open))
    if (focus) (open ? menu.querySelector('button') : btn).focus()
  }
  btn.addEventListener('click', () => setOpen(!menu.classList.contains('show'), true))
  document.addEventListener('click', e => { if (!btn.parentElement.contains(e.target)) setOpen(false) })
  btn.parentElement.addEventListener('focusout', e => { if (!btn.parentElement.contains(e.relatedTarget)) setOpen(false) })
  btn.parentElement.addEventListener('keydown', e => {
    if (e.key === 'Escape' && menu.classList.contains('show')) { e.preventDefault(); setOpen(false, true) }
  })
  $('#sidebar-library-refresh').onclick = () => void refreshLibrary()
  $('#sidebar-library-scan').onclick = () => { setOpen(false, true); void refreshLibrary(true) }
  menu.querySelectorAll('[data-extra]').forEach(button => button.onclick = () => {
    setOpen(false, true)
    openExtraView(button.dataset.extra)
  })
  menu.querySelectorAll('[data-tab]').forEach(button => button.onclick = () => {
    setOpen(false, true)
    openSection(button.dataset.tab)
  })
}

// ---------- 视图切换 ----------
const navigation = {
  home: [['推荐','home','','recommended'],['歌曲','lib-songs','','songs'],['专辑','groups','album','albums'],['歌手','groups','artist','artists'],['歌单','lib-playlists','','playlists'],['收藏','lib-songs','starred','favorites']],
  search: [['热歌','search','3778678','hot'],['飙升','search','19723756','trending'],['原创','search','2884035','original'],['歌单','playlists','','playlists']],
  tasks: [['下载任务','tasks','downloads','downloads'],['刮削任务','tasks','scrapes','scrapes']],
  scraper: [['批量刮削','scraper','','batch']],
  sources: [['音源管理','sources','','manage']],
  xiaoai: [['设备与播放','xiaoai','','devices'],['对话记录','speaker-log','history'],['播放记录','speaker-log','traces']],
  api: [['API 列表','api-list','','endpoints'],['APPKEY','api-key','','appkey'],['调用记录','api-calls','','calls'],['客户端接入','api-guide','','guide']],
  mine: [['我的','mine','','overview']],
  settings: [['曲库','settings','library'],['下载','settings','download'],['刮削','settings','scrape'],['通用','settings','general']],
}
const extraViews = { library: 'home', 'local-radio': 'mine', 'net-radio': 'mine' }
const legacyExtraViews = { 'local-radio': 'home', 'net-radio': 'search' }
const sectionHash = (section, index) => {
  const [, , sub, slug] = navigation[section][index]
  return `#/${section}/${slug || sub}`
}
const menuRoutes = new Map(Object.entries(navigation).flatMap(([section, children]) =>
  children.map((_, index) => [sectionHash(section, index), () => openSection(section, index, false)])))
for (const legacy of ['all', 'active', 'failed', 'done']) menuRoutes.set(`#/tasks/${legacy}`, () => openSection('tasks', 0, false))
for (const view of Object.keys(extraViews)) menuRoutes.set(`#/${extraViews[view]}/${view}`, () => openExtraView(view, false))
for (const [view, section] of Object.entries(legacyExtraViews)) menuRoutes.set(`#/${section}/${view}`, () => {
  history.replaceState(null, '', `#/${extraViews[view]}/${view}`)
  renderedHash = location.hash
  openExtraView(view, false)
})
let renderedHash
function recordMenuRoute(hash) {
  if (location.hash !== hash && (location.hash || hash !== sectionHash('home', 0))) history.pushState(null, '', hash)
  renderedHash = location.hash
}
function restoreMenuRoute() {
  if (renderedHash === location.hash) return
  const restore = menuRoutes.get(location.hash) || (/^#\/xiaoai\/traces\/[\w-]{1,128}$/.test(location.hash) && menuRoutes.get('#/xiaoai/traces'))
  if (!restore && location.hash) history.replaceState(null, '', location.pathname + location.search)
  renderedHash = location.hash
  if (restore) restore()
  else openSection('home', 0, false)
}
function openExtraView(view, record = true) {
  if (!Object.hasOwn(extraViews, view)) return
  window.speakerLog?.('')
  clearApiKeyPanel()
  libraryGroup = null
  currentSection = extraViews[view]
  currentSub = view
  if (record) recordMenuRoute(`#/${currentSection}/${view}`)
  drawRail(currentSection, -1)
  $$('.view').forEach(v => v.classList.toggle('active', v.id === 'view-' + view))
  updateTopSearch()
  if (view === 'library') loadLibraryStats()
  else if (view === 'net-radio') loadNetRadio()
  else loadLocalRadio()
}
const lastChild = Object.fromEntries(Object.keys(navigation).map(key => [key, 0]))
let currentSection = 'home', currentSub = '', libraryGroup = null
const sectionHeadings = {
  home: ['YOUR PERSONAL LIBRARY', '我的音乐', '一个只属于你的收藏空间'],
  search: ['DISCOVER SOMETHING NEW', '网络音乐', '发现新的喜欢，让它成为你的收藏'],
  tasks: ['A HOME FOR YOUR MUSIC', '任务中心', '从新的喜欢，到个人收藏。每一步都有迹可循。'],
  scraper: ['SCRAPE YOUR LIBRARY', '音乐刮削', '按目录或歌曲文件批量补全封面、歌词与标签。'],
  mine: ['MY MUSICHUB', '我的', '设置偏好，收听电台，管理音箱。'],
  settings: ['MAKE IT YOURS', '系统设置', '连接你的曲库，安排音乐的归处。'],
  api: ['DEVELOPER TOOLS', '系统API', '查看接口、管理应用密钥与调用记录。'],
  sources: ['MUSIC SOURCES', '三方音源', '管理用于搜索、试听和下载的音源。'],
  xiaoai: ['XIAOAI SPEAKER', '小爱音箱', '连接米家账号，选择音箱并控制播放。'],
}
const searchPanes = {
  'view-home': 'library-entry-search', 'view-lib-songs': 'top-search-songs',
  'view-lib-playlists': 'top-search-playlists', 'view-groups': 'top-search-groups',
  'view-search': 'search-form', 'view-playlists': 'top-search-online-playlists',
}
function renderSectionHeading(section) {
  const [eyebrow, title, description] = sectionHeadings[section]
  $('#section-eyebrow').textContent = eyebrow
  $('#section-title').textContent = title
  const size = lastLibraryStatus?.librarySize
  $('#section-description').textContent = section === 'home' && Number.isFinite(size)
    ? `${size} 首音乐 · ${description}` : description
}
function updateTopSearch() {
  const paneId = searchPanes[$('.view.active')?.id]
  $('#top-search').hidden = !paneId
  $$('#top-search .top-search-pane').forEach(pane => { pane.hidden = pane.id !== paneId })
}
function openLibraryView(view) {
  openSection('home', navigation.home.findIndex(([, target]) => target === view))
}
$('#library-entry-search').addEventListener('submit', event => {
  event.preventDefault()
  const query = $('#library-entry-keyword').value.trim()
  if (!query) return
  rememberLibrarySearch(query)
  window.searchMusicHub(query)
})
$('#top-search-shortcut').textContent = /Mac/.test(navigator.platform) ? '⌘ F' : 'Ctrl F'
document.addEventListener('keydown', event => {
  if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'f' || $('#top-search').hidden) return
  if (document.querySelector('dialog[open]') || !$('#quality-modal').hidden) return
  const input = $('#top-search .top-search-pane:not([hidden]) input')
  if (input) { event.preventDefault(); input.focus(); input.select() }
})
function drawRail(section, index) {
  renderSectionHeading(section)
  const nav = $('#section-rail')
  const tabs = section === 'mine' ? [] : navigation[section]
  nav.replaceChildren(...tabs.map(([label], i) => {
    const b = document.createElement('button'); b.type = 'button'; b.textContent = label
    if (i === index) b.setAttribute('aria-current','page')
    b.onclick = () => openSection(section,i); return b
  }))
  // Settings and speaker pages are entered from 我的. Keep the parent entry highlighted.
  const activeSection = section === 'settings' || section === 'xiaoai' ? 'mine' : section
  for (const b of $$('.section-switcher button')) {
    if (b.dataset.section === activeSection) b.setAttribute('aria-current','page'); else b.removeAttribute('aria-current')
  }
}
function openSection(section, index = lastChild[section], record = true) {
  if (!Object.hasOwn(navigation, section) || !navigation[section][index]) return
  if (record) recordMenuRoute(sectionHash(section, index))
  currentSection = section; libraryGroup = null
  // Reopening the main speaker menu must not implicitly fetch private conversations.
  lastChild[section] = section === 'xiaoai' && navigation[section][index][2] === 'history' ? 0 : index
  const [label, view, sub] = navigation[section][index]; currentSub = sub || ''
  if (view !== 'api-key') clearApiKeyPanel()
  drawRail(section,index); $$('.view').forEach(v => v.classList.toggle('active',v.id === 'view-'+view))
  window.syncSpeakerPage?.(view === 'xiaoai')
  window.speakerLog?.(view === 'speaker-log' ? sub : '')
  updateTopSearch()
  if (view === 'home') loadHome()
  if (view === 'groups') loadGroups(sub,label)
  if (view === 'lib-playlists') loadLibPlaylists()
  if (view === 'lib-songs') { $('#lib-group-back').hidden = true; libSongsPage = 1; loadLibSongs() }
  if (view === 'playlists') loadPlaylists()
  if (view === 'search') { const rank = $(`#rank-tabs [data-id="${sub}"]`); $$('#rank-tabs .ptab').forEach(t => t.classList.toggle('active', t===rank)); ++networkSearchRequest; loadSearchSquare() }
  if (view === 'tasks') {
    activeScrapeJobId = null
    scrapeDetailPage = 1
    renderTaskCenterTab()
    globalTasksTick()
  } else if (activeScrapeJobId) {
    activeScrapeJobId = null
    scrapeDetailPage = 1
  }
  if (view === 'scraper') window.musicScraper?.('open')
  if (view === 'sources') loadSources()
  if (view === 'api-list') loadApiList()
  if (view === 'api-key') loadApiKeyPanel()
  if (view === 'api-calls') loadApiCalls()
  if (view === 'settings') switchSettingsSub(sub)
}
let browseRequest = 0
let browseGroups = []
function renderGroups(kind) {
  const list = $('#group-list')
  const term = $('#group-keyword').value.trim().toLocaleLowerCase()
  const items = browseGroups.filter(group => group.name.toLocaleLowerCase().includes(term))
  list.dataset.kind = kind
  list.replaceChildren(...items.map(({name, count, coverArt}) => {
    const b = document.createElement('button'); b.type = 'button'
    b.innerHTML = `<span class="browse-art">${coverHtml(coverArt ? '/api/v1/navidrome/cover/' + encodeURIComponent(coverArt) : '', name, 'browse-img', 'browse-placeholder')}${kind === 'artist' ? `<span class="artist-count">${Number(count) || 0} 首歌</span>` : ''}</span><span class="browse-title"></span>`
    b.lastElementChild.textContent = name
    b.onclick = () => {
      libraryGroup = {kind, name}; list.closest('.view').classList.remove('active'); $('#view-lib-songs').classList.add('active')
      updateTopSearch()
      clearTimeout(libSongsFilterTimer)
      $('#lib-group-back').hidden = false; $('#lib-group-back').textContent = `← ${name}`
      $('#lib-songs-keyword').value = ''; libSongsKeyword = ''; libSongsPage = 1; loadLibSongs()
    }
    return b
  }))
  if (!items.length) list.textContent = term ? '没有匹配的结果' : '暂无内容'
}
async function loadGroups(kind, label) {
  const request = ++browseRequest
  const input = $('#group-keyword'), list = $('#group-list')
  if (list.dataset.kind !== kind) input.value = ''
  input.placeholder = `搜索${label}`
  input.oninput = null
  list.textContent = '加载中…'
  try {
    const groups = await fetchJSON('/api/v1/navidrome/groups?kind=' + kind)
    if (request !== browseRequest || currentSub !== kind || currentSection !== 'home') return
    browseGroups = groups
    input.oninput = () => renderGroups(kind)
    renderGroups(kind)
  } catch (e) { if (request === browseRequest) list.textContent = e.message }
}
$('#lib-group-back').onclick = () => openSection('home')
$$('.section-switcher button').forEach(b=>b.onclick=()=>openSection(b.dataset.section))

// 搜索页热榜推荐（未搜索时显示，直接展示榜单歌曲）
// 缓存持久化到 localStorage（10分钟过期），避免每次登录重载慢
const RANK_CACHE_TTL = 30 * 60 * 1000
function getRankCache(key) {
  try {
    const raw = localStorage.getItem('rank:' + key)
    if (!raw) return null
    const obj = JSON.parse(raw)
    if (Date.now() - obj.ts > RANK_CACHE_TTL) return null
    return obj.list
  } catch { return null }
}
function setRankCache(key, list) {
  try { localStorage.setItem('rank:' + key, JSON.stringify({ ts: Date.now(), list })) } catch { /* quota */ }
}
let rankLoadRequest = 0

async function loadSearchSquare() {
  // 切到热榜首页（隐藏搜索结果页）
  $('#search-home').hidden = false
  $('#search-results-page').hidden = true
  // 默认选第一个榜单标签
  const firstTab = $('#rank-tabs .ptab.active') || $('#rank-tabs .ptab')
  if (firstTab) {
    await loadRankSongs(firstTab.dataset.src, firstTab.dataset.id, firstTab.dataset.name)
  }
}
// 返回网络时丢弃未完成的搜索，保留当前榜单。
let networkSearchRequest = 0
$('#search-back').addEventListener('click', () => {
  ++networkSearchRequest
  loadSearchSquare()
})
$('#rank-playlists')?.addEventListener('click', () => openSection('search',3))

// 榜单标签切换
$$('#rank-tabs .ptab[data-src]').forEach((t) => t.addEventListener('click', () => {
  $$('#rank-tabs .ptab').forEach((x) => x.classList.toggle('active', x === t))
  loadRankSongs(t.dataset.src, t.dataset.id, t.dataset.name)
}))

// 加载某榜单歌曲，渲染到 #search-square-list（卡片式 + 曲库匹配）
async function loadRankSongs(source, id, name) {
  const request = ++rankLoadRequest
  const el = $('#search-square-list')
  if (!el) return
  const cacheKey = `${source}:${id}`
  el.innerHTML = '<div class="empty">加载中…</div>'
  state.results = []
  state.selectedForCreate.clear()
  state.matchMap = new Map()
  state.createMap = new Map()
  state.createCtx = { name: name + ' - 热榜', cover: '', desc: '' }
  updateGlobalCreateBtn()
  try {
    let list = getRankCache(cacheKey)
    if (!list) {
      const d = await fetchJSON(`/api/v1/ranks/${encodeURIComponent(source)}/${encodeURIComponent(id)}?limit=50`)
      list = d.list || []
      setRankCache(cacheKey, list)
    }
    if (request !== rankLoadRequest) return
    const group = renderGroup(source, list, null, { batchDownload: true })
    const h3 = group.querySelector('h3')
    if (h3) h3.textContent = `${name} · ${list.length} 首`
    el.innerHTML = ''
    el.appendChild(group)
    matchSearchResults()
  } catch (err) {
    if (request !== rankLoadRequest) return
    el.innerHTML = `<div class="empty">加载失败：${escapeHtml(err.message)}</div>`
  }
}

// Search history is local to this browser and separate for each catalog.
function bindSearchHistory(input, scope) {
  if (!input) return () => {}
  const key = `music-hub:search:${scope}`
  const options = document.createElement('datalist')
  options.id = `search-history-${scope}`
  input.setAttribute('list', options.id)
  input.after(options)
  let history = []
  try {
    const stored = JSON.parse(localStorage.getItem(key) || '[]')
    if (Array.isArray(stored)) history = stored.filter(x => typeof x === 'string').slice(0, 12)
  } catch (_) {}
  const render = () => options.replaceChildren(...history.map(value => new Option(value)))
  render()
  return keyword => {
    if (!keyword) return
    history = [keyword, ...history.filter(value => value !== keyword)].slice(0, 12)
    try { localStorage.setItem(key, JSON.stringify(history)) } catch (_) {}
    render()
  }
}
const rememberNetworkSearch = bindSearchHistory($('#keyword'), 'network')
const rememberLibrarySearch = bindSearchHistory($('#lib-songs-keyword'), 'library')

// ---------- 搜索 ----------
$('#search-form').addEventListener('submit', async (e) => {
  e.preventDefault()
  const keyword = $('#keyword').value.trim()
  if (!keyword) return
  const request = ++networkSearchRequest
  rememberNetworkSearch(keyword)
  const platform = $('#platform').value
  // 切到搜索结果页
  $('#search-home').hidden = true
  $('#search-results-page').hidden = false
  $('#search-status').textContent = '搜索中…'
  $('#results').innerHTML = ''
  state.results = []
  state.selected.clear()
  state.selectedForCreate.clear()
  state.matchMap = new Map()
  state.createMap = new Map()
  state.createCtx = { name: '', cover: '', desc: '' }
  updateGlobalCreateBtn()

  try {
    if (platform === 'aggregate') {
      const r = await fetchJSON(`/api/v1/search/aggregate?keyword=${encodeURIComponent(keyword)}&page=1`)
      if (request === networkSearchRequest) renderAggregate(r)
    } else {
      const r = await fetchJSON(`/api/v1/search?keyword=${encodeURIComponent(keyword)}&platform=${platform}&page=1`)
      if (request === networkSearchRequest) renderSingle(platform, r)
    }
  } catch (err) {
    if (request === networkSearchRequest) $('#search-status').textContent = `搜索失败: ${err.message}`
  }
})

// ---------- 歌单搜索渲染 ----------
function renderSongListAggregate(data) {
  const container = $('#results')
  let total = 0
  for (const pr of data.results) {
    if (pr.ok && pr.list.length) total += pr.list.length
    container.appendChild(renderSongListGroup(pr.platform, pr.list, pr.ok ? null : pr.error))
  }
  $('#search-status').textContent = total ? `共 ${total} 个歌单` : '无结果'
}

function renderSongListSingle(platform, data) {
  $('#results').appendChild(renderSongListGroup(platform, data.list, null))
  $('#search-status').textContent = data.list.length ? `共 ${data.list.length} 个歌单` : '无结果'
}

function renderSongListGroup(platform, list, error) {
  const group = document.createElement('div')
  group.className = 'platform-group'
  const title = document.createElement('h3')
  title.textContent = PLATFORM_NAME[platform] || platform
  if (error) {
    const e = document.createElement('span'); e.className = 'err'; e.textContent = `  加载失败: ${error}`
    title.appendChild(e)
  }
  group.appendChild(title)
  if (!list || !list.length) {
    if (!error) { const p = document.createElement('div'); p.className = 'empty'; p.textContent = '无结果'; group.appendChild(p) }
    return group
  }
  const table = document.createElement('table')
  table.innerHTML = `<thead><tr><th>歌单</th><th>创建者</th><th>歌曲数</th><th>播放量</th><th>操作</th></tr></thead><tbody></tbody>`
  const tbody = table.querySelector('tbody')
  for (const sl of list) {
    const tr = document.createElement('tr')
    tr.innerHTML = `
      <td>${escapeHtml(sl.name)}</td>
      <td>${escapeHtml(sl.author || '')}</td>
      <td>${sl.total ?? ''}</td>
      <td>${escapeHtml(String(sl.play_count ?? ''))}</td>
      <td class="act"><button data-open="1">查看歌曲</button></td>`
    tr.querySelector('[data-open]').addEventListener('click', () => openSongListDetail(platform, String(sl.id), sl.name))
    tbody.appendChild(tr)
  }
  group.appendChild(table)
  return group
}

async function openSongListDetail(platform, id, name) {
  $('#search-status').textContent = `加载歌单「${name}」…`
  try {
    const d = await fetchJSON(`/api/v1/search/songlist/detail?platform=${platform}&id=${encodeURIComponent(id)}`)
    // 复用歌曲搜索的渲染 + 批量下载/加歌单能力
    $('#results').innerHTML = ''
    state.results = []
    state.selected.clear()
    updateSelectedCount()
    const back = document.createElement('button')
    back.textContent = '← 返回歌单列表'
    back.className = 'linkbtn'
    back.style.margin = '4px 0 10px'
    back.addEventListener('click', () => $('#search-form').dispatchEvent(new Event('submit')))
    $('#results').appendChild(back)
    $('#results').appendChild(renderGroup(platform, d.list, null))
    finalizeSearch(d.list.length)
    $('#search-status').textContent = `${d.info?.name || name} · 共 ${d.list.length} 首（可勾选批量下载 / 加入歌单）`
  } catch (err) {
    $('#search-status').textContent = `歌单详情加载失败: ${err.message}`
  }
}

function renderAggregate(data) {
  const container = $('#results')
  let totalCount = 0
  for (const pr of data.results) {
    if (pr.ok && pr.list.length) totalCount += pr.list.length
    container.appendChild(renderGroup(pr.platform, pr.list, pr.ok ? null : pr.error))
  }
  finalizeSearch(totalCount)
  matchSearchResults()
}

function renderSingle(platform, data) {
  const container = $('#results')
  container.appendChild(renderGroup(platform, data.list, null))
  finalizeSearch(data.list.length)
  matchSearchResults()
}

function finalizeSearch(count) {
  $('#search-status').textContent = count ? `共 ${count} 首` : '无结果'
}

function renderGroup(platform, list, error, { batchDownload = false } = {}) {
  const group = document.createElement('div')
  group.className = 'platform-group'
  const title = document.createElement('h3')
  title.textContent = PLATFORM_NAME[platform] || platform
  if (error) {
    const e = document.createElement('span'); e.className = 'err'; e.textContent = `  加载失败: ${error}`
    title.appendChild(e)
  }
  group.appendChild(title)
  if (!list || !list.length) {
    if (!error) { const p = document.createElement('div'); p.className = 'empty'; p.textContent = '无结果'; group.appendChild(p) }
    return group
  }

  const grid = document.createElement('div')
  grid.className = 'song-grid'
  for (const raw of list) {
    const item = { ...raw, platform }
    state.results.push(item)
    const key = rowKey(item)
    const card = document.createElement('div')
    card.className = 'song-card'
    card.dataset.key = key
    card.innerHTML = `
      <div class="song-card-top">
        <input type="checkbox" class="create-chk" data-key="${key}" data-matched="0" title="勾选已匹配歌曲创建歌单" />
        <div class="song-cover-wrap">
          ${coverHtml(item.img, item.name)}
          <div class="song-wave" aria-hidden="true"><i></i><i></i><i></i><i></i></div>
        </div>
        <div class="song-card-info">
          <div class="song-card-title">${escapeHtml(item.name)}</div>
          <div class="song-card-artist">${escapeHtml(item.singer)}${item.albumName ? ' · ' + escapeHtml(item.albumName) : ''}</div>
        </div>
      </div>
      <div class="song-card-bottom">
        <span class="match-col" data-key="${key}"><span class="pending">…</span></span>
        <div class="song-card-act">
          <button class="preview-btn" data-key="${key}">▶播放</button>
          <button class="dl-one" data-key="${key}">⬇下载</button>
        </div>
      </div>`
    grid.appendChild(card)
  }
  group.appendChild(grid)
  if (batchDownload) mountBatchDownload(group, list.map((item) => ({ ...item, platform })))
  bindSongCardEvents(group)
  return group
}

// 歌曲卡片事件绑定（renderGroup / renderPlaylistDetail 共用）
function bindSongCardEvents(container) {
  container.querySelectorAll('.preview-btn').forEach((b) => b.addEventListener('click', (e) => {
    e.stopPropagation()
    const it = state.results.find((r) => rowKey(r) === b.dataset.key)
    if (it) previewSong(it.platform, it, `${it.name} - ${it.singer}`)
  }))
  container.querySelectorAll('.dl-one').forEach((b) => b.addEventListener('click', async (e) => {
    e.stopPropagation()
    if (b.disabled) return
    const it = state.results.find((r) => rowKey(r) === b.dataset.key)
    if (!it) return
    const choice = await pickQuality(it)
    if (!choice) return
    try {
      await fetchJSON('/api/v1/download', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ platform: it.platform, musicInfo: it, ...choice }) })
      toast(`已提交下载：${it.name}`)
    } catch (err) { toast(`下载失败: ${err.message}`) }
  }))
  container.querySelectorAll('.create-chk').forEach((cb) => cb.addEventListener('click', (e) => e.stopPropagation()))
  container.querySelectorAll('.song-card').forEach((card) => card.addEventListener('click', (e) => {
    if (e.target.closest('button, a, input')) return
    if (container.classList.contains('batch-download-mode')) {
      const checkbox = card.querySelector('.batch-dl-chk')
      if (checkbox && !checkbox.disabled) {
        checkbox.checked = !checkbox.checked
        checkbox.dispatchEvent(new Event('change', { bubbles: true }))
      }
      return
    }
    const cb = card.querySelector('.create-chk')
    if (!cb || cb.dataset.matched !== '1') return
    cb.checked = !cb.checked
    card.classList.toggle('song-card-selected', cb.checked)
    toggleSelectedForCreate(cb.dataset.key, cb.checked)
  }))
}

// 异步给搜索结果打"已在曲库"标记
async function matchSearchResults() {
  if (!state.results.length) return
  const results = state.results
  const songs = results.map((it) => ({ title: it.name, artist: it.singer, source: it.platform }))
  try {
    const r = await fetchJSON('/api/v1/navidrome/match/songs', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ songs }),
    })
    if (state.results !== results) return // 快速切换榜单时，旧匹配结果不能覆盖新列表。
    state.matchMap = new Map()
    state.createMap = new Map()
    r.results.forEach((m) => {
      const item = state.results[m.index]
      if (!item) return
      const key = rowKey(item)
      state.matchMap.set(key, m)
      if (m.matched) state.createMap.set(key, { libId: m.libId, title: m.libTitle, artist: m.libArtist, platform: item.platform })
    })
    applyMatchMarks()
    updateBatchDownloadMatches()
  } catch (err) {
    if (state.results !== results) return
    $('#search-status').textContent += `（曲库匹配失败：${err.message}）`
    updateBatchDownloadMatches('曲库匹配失败，请刷新列表后重试')
  }
}

function applyMatchMarks() {
  $$('.song-card[data-key]').forEach((card) => {
    const key = card.dataset.key
    const m = state.matchMap.get(key)
    const cell = card.querySelector('.match-col')
    const cb = card.querySelector('.create-chk')
    const dlBtn = card.querySelector('.dl-one')
    if (!cell || !cb) return
    if (m?.matched) {
      cell.innerHTML = `<span class="ok">✓已在曲库${m.isFuzzy ? ' (模糊)' : ''}</span>`
      cb.dataset.matched = '1'
      cb.title = '勾选后可创建 Navidrome 歌单'
      cb.style.visibility = 'visible'
      if (dlBtn) { dlBtn.disabled = true; dlBtn.classList.add('disabled'); dlBtn.title = '已在曲库' }
    } else {
      cell.innerHTML = `<span class="muted">未收录</span>`
      cb.dataset.matched = '0'
      cb.style.visibility = 'hidden'  // 未匹配不显示创建勾选
      if (dlBtn) { dlBtn.disabled = false; dlBtn.classList.remove('disabled') }
    }
  })
}

// 创建球勾选枢纽：仅已匹配歌曲可勾选进创建球
function toggleSelectedForCreate(key, on) {
  const m = state.matchMap.get(key)
  if (!m?.matched) {
    const cb = document.querySelector(`.create-chk[data-key="${key}"]`)
    if (cb) { cb.checked = false; toast('未匹配歌曲请先下载补库') }
    return
  }
  if (on) state.selectedForCreate.add(key)
  else state.selectedForCreate.delete(key)
  updateGlobalCreateBtn()
}

// ---------- 计数（批量下载条已移除，勾选改为创建歌单球用）----------
function updateSelectedCount() { /* no-op：原批量下载条已删除 */ }
function selectedItems() {
  return state.results.filter((it) => state.selected.has(rowKey(it)))
}

// ---------- 批量下载：选择与提交 ----------
function createBatchDownloadSelection(items) {
  const unique = new Map()
  for (const raw of items) {
    const item = { ...raw, platform: raw.platform || raw.source }
    if (item.platform && item.songmid && item.name) unique.set(rowKey(item), item)
  }
  let matched = new Set()
  const selected = new Set()
  const eligible = (key) => unique.has(key) && !matched.has(key)
  return {
    items: [...unique.values()],
    setMatched(keys) {
      matched = new Set(keys)
      for (const key of selected) if (!eligible(key)) selected.delete(key)
    },
    eligible,
    toggle(key, on) { if (on && eligible(key)) selected.add(key); else selected.delete(key) },
    selectAll() { for (const key of unique.keys()) if (eligible(key)) selected.add(key) },
    clear() { selected.clear() },
    selectedItems: () => [...unique].filter(([key]) => selected.has(key)).map(([, item]) => item),
  }
}
async function submitBatchDownloads(items, quality, submit, onAccepted = () => {}) {
  const result = { accepted: [], rejected: [], uncertain: [], unsubmitted: [], error: '' }
  for (let offset = 0; offset < items.length; offset += 200) {
    const chunk = items.slice(offset, offset + 200)
    let response
    try {
      response = await submit({ quality, items: chunk.map((item) => ({ platform: item.platform, musicInfo: item })) })
      if (!Array.isArray(response?.accepted) || !Array.isArray(response?.rejected)) throw new Error('批量下载响应格式异常')
      const indices = new Set()
      for (const entry of [...response.accepted, ...response.rejected]) {
        if (!Number.isInteger(entry.index) || entry.index < 0 || entry.index >= chunk.length || indices.has(entry.index)) throw new Error('批量下载响应索引异常')
        indices.add(entry.index)
      }
      if (indices.size !== chunk.length || response.accepted.some((entry) => !entry.id)) throw new Error('批量下载响应不完整')
    } catch (err) {
      // 请求可能已在服务端执行：不自动重试，以免生成重复下载任务。
      result.uncertain.push(...chunk)
      result.unsubmitted.push(...items.slice(offset + chunk.length))
      result.error = err.message
      break
    }
    const accepted = response.accepted.map((entry) => chunk[entry.index])
    result.accepted.push(...accepted)
    result.rejected.push(...response.rejected.map((entry) => ({ item: chunk[entry.index], error: entry.error })))
    onAccepted(accepted)
  }
  return result
}

// ---------- 批量下载：界面 ----------
const batchDownloadViews = new WeakMap()
function mountBatchDownload(container, items, { ready = false, matchedKeys = [] } = {}) {
  const selection = createBatchDownloadSelection(items)
  selection.setMatched(matchedKeys)
  const view = { selection, ready, active: false, busy: false, error: '', result: '' }
  batchDownloadViews.set(container, view)
  container.dataset.batchDownload = '1'
  const toolbar = document.createElement('div')
  toolbar.className = 'batch-download-toolbar'
  toolbar.innerHTML = `<div class="batch-download-actions">
    <button class="batch-download-toggle" aria-expanded="false">⬇ 批量下载</button>
    <div class="batch-download-controls" hidden>
      <button class="batch-download-all">全选未收录</button>
      <button class="batch-download-clear">取消全选</button>
      <span class="batch-download-count"></span>
      <button class="batch-download-submit">选择音质并下载</button>
    </div>
    <span class="batch-download-hint"></span>
  </div><div class="batch-download-result" role="status" aria-live="polite" hidden></div>`
  container.insertBefore(toolbar, container.querySelector('.song-grid'))
  const byKey = new Map(selection.items.map((item) => [rowKey(item), item]))
  container.querySelectorAll('.song-card').forEach((card) => {
    const item = byKey.get(card.dataset.key)
    if (!item) return
    const checkbox = document.createElement('input')
    checkbox.type = 'checkbox'
    checkbox.className = 'batch-dl-chk'
    checkbox.dataset.key = card.dataset.key
    checkbox.setAttribute('aria-label', `选择下载：${item.name} - ${item.singer || ''}`)
    checkbox.addEventListener('click', (e) => e.stopPropagation())
    checkbox.addEventListener('change', () => {
      if (!view.busy && view.ready) selection.toggle(checkbox.dataset.key, checkbox.checked)
      updateBatchDownloadView(container)
    })
    card.querySelector('.song-card-top').prepend(checkbox)
  })
  toolbar.querySelector('.batch-download-toggle').addEventListener('click', () => {
    if (view.busy) return
    view.active = !view.active
    updateBatchDownloadView(container)
  })
  toolbar.querySelector('.batch-download-all').addEventListener('click', () => {
    if (view.ready && !view.busy) selection.selectAll()
    updateBatchDownloadView(container)
  })
  toolbar.querySelector('.batch-download-clear').addEventListener('click', () => {
    if (!view.busy) selection.clear()
    updateBatchDownloadView(container)
  })
  toolbar.querySelector('.batch-download-submit').addEventListener('click', () => downloadBatchSelection(container))
  updateBatchDownloadView(container)
}
function updateBatchDownloadView(container) {
  const view = batchDownloadViews.get(container)
  if (!view) return
  const { selection, ready, busy, active } = view
  const selected = new Set(selection.selectedItems().map(rowKey))
  const available = selection.items.filter((item) => selection.eligible(rowKey(item))).length
  container.classList.toggle('batch-download-mode', active)
  const createAll = container.querySelector('#pl-select-all-matched')
  if (createAll) createAll.disabled = active || !selection.items.some((item) => !selection.eligible(rowKey(item)))
  const toggle = container.querySelector('.batch-download-toggle')
  toggle.textContent = active ? '退出批量下载' : '⬇ 批量下载'
  toggle.disabled = busy
  toggle.setAttribute('aria-expanded', String(active))
  container.querySelector('.batch-download-controls').hidden = !active
  const all = container.querySelector('.batch-download-all')
  all.textContent = `全选未收录（${ready ? available : '…'}）`
  all.disabled = !ready || busy || !available
  container.querySelector('.batch-download-clear').disabled = busy || !selected.size
  container.querySelector('.batch-download-count').textContent = `已选 ${selected.size} 首`
  const submit = container.querySelector('.batch-download-submit')
  submit.textContent = busy ? '处理中…' : `选择音质并下载（${selected.size}）`
  submit.disabled = !ready || busy || !selected.size
  container.querySelector('.batch-download-hint').textContent = view.error || (!ready ? '曲库匹配中…' : (available ? '仅下载未收录歌曲' : '所有歌曲均已在曲库'))
  const result = container.querySelector('.batch-download-result')
  result.hidden = !view.result
  result.textContent = view.result
  container.querySelectorAll('.batch-dl-chk').forEach((checkbox) => {
    checkbox.disabled = !ready || busy || !selection.eligible(checkbox.dataset.key)
    checkbox.checked = selected.has(checkbox.dataset.key)
    checkbox.title = !ready ? '等待曲库匹配完成' : selection.eligible(checkbox.dataset.key) ? '勾选加入批量下载' : '已在曲库，跳过下载'
    checkbox.closest('.song-card').classList.toggle('batch-download-selected', checkbox.checked)
  })
}
async function downloadBatchSelection(container) {
  const view = batchDownloadViews.get(container)
  if (!view || !view.ready || view.busy || !view.selection.selectedItems().length) return
  view.busy = true
  view.result = ''
  updateBatchDownloadView(container)
  try {
    const choice = await pickQuality(null, { batchCount: view.selection.selectedItems().length })
    if (!choice || batchDownloadViews.get(container) !== view || !container.isConnected) return
    let acceptedCount = 0
    const result = await submitBatchDownloads(view.selection.selectedItems(), choice.quality,
      (body) => fetchJSON('/api/v1/download/batch', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...body, scrapeTargetId: choice.scrapeTargetId }) }),
      (accepted) => {
        accepted.forEach((item) => view.selection.toggle(rowKey(item), false))
        acceptedCount += accepted.length
        view.result = `已加入下载队列 ${acceptedCount} 首…`
        updateBatchDownloadView(container)
      })
    view.result = `已加入下载队列 ${result.accepted.length} 首`
    if (result.rejected.length) view.result += `；${result.rejected.length} 首提交失败，已保留勾选`
    if (result.uncertain.length) view.result += `；${result.uncertain.length} 首提交结果未知，请先检查下载任务再重试（${result.error}）`
    if (result.unsubmitted.length) view.result += `；${result.unsubmitted.length} 首尚未提交`
    if (result.accepted.length) { globalTasksTick(); toast(`已提交 ${result.accepted.length} 首下载，请在下载任务中查看进度`) }
  } catch (err) { view.result = `批量下载失败：${err.message}` }
  finally { view.busy = false; updateBatchDownloadView(container) }
}
function updateBatchDownloadMatches(error = '') {
  const currentKeys = new Set(state.results.map(rowKey))
  document.querySelectorAll('[data-batch-download]').forEach((container) => {
    const view = batchDownloadViews.get(container)
    if (!view || !view.selection.items.every((item) => currentKeys.has(rowKey(item)))) return
    view.ready = !error
    view.error = error
    view.selection.setMatched([...state.matchMap].filter(([, match]) => match.matched).map(([key]) => key))
    updateBatchDownloadView(container)
  })
}

// ---------- 歌单广场（平台标签 + 搜歌单 + 详情已匹配/未匹配分组）----------
// 缓存持久化到 localStorage（10分钟过期）
let plActivePlatform = ''
function getPlCache(key) {
  try { const raw = localStorage.getItem('pl:' + key); if (!raw) return null
    const o = JSON.parse(raw); if (Date.now() - o.ts > RANK_CACHE_TTL) return null; return o.groups } catch { return null }
}
function setPlCache(key, groups) {
  try { localStorage.setItem('pl:' + key, JSON.stringify({ ts: Date.now(), groups })) } catch {}
}
async function loadPlaylists() {
  // 切到歌单首页
  $('#pl-home').hidden = false
  $('#pl-detail').hidden = true
  const cacheKey = plActivePlatform || 'all'
  const cached = getPlCache(cacheKey)
  if (cached) { renderPlaylistGrid(cached); return }
  $('#pl-status').innerHTML = '<div class="status">加载广场推荐…</div>'
  try {
    const d = await fetchJSON('/api/v1/square/hot' + (plActivePlatform ? `?platform=${plActivePlatform}` : ''))
    const groups = d.groups || []
    setPlCache(cacheKey, groups)
    renderPlaylistGrid(groups)
  } catch (err) {
    $('#pl-status').innerHTML = `<div class="status err">${escapeHtml(err.message)}</div>`
  }
}
// 统一歌单卡片 HTML（热榜歌单 / 曲库歌单 / 曲库概览 三处复用，避免样式漂移）
// p 归一化字段：name, cover(封面URL|空), count(歌曲数), desc(描述), playKind('net'|'nav'), dataSrc(网络歌单平台，可选)
function playlistCardHtml(p) {
  const cover = coverHtml(p.cover, p.name, 'pl-img', 'pl-cover-ph', true)
  const srcAttr = p.dataSrc ? ` data-src="${escapeHtml(p.dataSrc)}"` : ''
  return `<div class="pl-card" tabindex="0" data-id="${escapeHtml(p.id)}" data-name="${escapeHtml(p.name)}" data-play="${p.playKind}"${srcAttr}>
    <div class="pl-cover">${cover}
      <button type="button" class="pl-play-btn" aria-label="播放歌单">▶</button>
    </div>
    <div class="pl-name">${escapeHtml(p.name)}</div>
    ${p.hideCount ? '' : `<div class="pl-meta">${escapeHtml(p.playCount || `${p.count || 0} 首歌曲`)}</div>`}
    ${p.desc ? `<div class="pl-desc">${escapeHtml(p.desc)}</div>` : ''}
  </div>`
}
// 绑定卡片：hover 播放按钮 → 整单播放（stopPropagation 不触发卡片进详情）
function bindPlaylistCards(scope, onPlay) {
  $$(`${scope} .pl-card`).forEach(card => card.addEventListener('keydown', e => {
    if (e.target === card && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); card.click() }
  }))
  $$(`${scope} .pl-play-btn`).forEach((btn) => {
    btn.addEventListener('click', (e) => { e.stopPropagation(); onPlay(btn.closest('.pl-card')) })
  })
}
// 统一歌单详情页顶部 header：封面 + 名称 + 描述 + 右侧[▶播放][循环模式]
// info: { cover, name, desc, count, onPlay(整单播放回调) }
function playlistDetailHeaderHtml(info) {
  const cover = info.cover
    ? `<img src="${escapeHtml(info.cover)}" class="pl-detail-cover" onerror="this.style.display='none';this.nextElementSibling.style.display='flex'"><div class="pl-detail-cover-ph" style="display:none">🎶</div>`
    : `<div class="pl-detail-cover-ph">🎶</div>`
  const editBtn = info.editable ? `<button class="pl-edit-btn" title="编辑歌单">✏️</button>` : ''
  const deleteBtn = info.editable ? `<button class="pl-delete-btn" title="删除歌单">🗑</button>` : ''
  const descLine = info.desc ? `<div class="pl-detail-desc">${escapeHtml(info.desc)}</div>` : ''
  const metaLine = info.meta ? `<div class="pl-detail-meta-info">${escapeHtml(info.meta)}</div>` : ''
  return `<div class="pl-detail-head">
    ${cover}
    <div class="pl-detail-meta">
      <h2 class="pl-detail-name">${escapeHtml(info.name)}</h2>
      ${descLine}
      <div class="pl-detail-bottom">
        ${metaLine}
        <div class="pl-detail-act">
          <button class="pl-detail-play">▶ 播放</button>
          <button class="pl-loop-btn" title="顺序播放">▶▶</button>
        ${editBtn}
        ${deleteBtn}
        </div>
      </div>
    </div>
  </div>`
}
// 绑定详情 header 的播放 + 循环按钮（+ 可选编辑/删除）
function bindDetailHeader(scope, onPlay, onEdit, onDelete) {
  const playBtn = $(`${scope} .pl-detail-play`)
  if (playBtn) playBtn.addEventListener('click', onPlay)
  const loopBtn = $(`${scope} .pl-loop-btn`)
  if (loopBtn) {
    updateLoopBtn() // 同步所有循环按钮图标
    loopBtn.addEventListener('click', cycleLoopMode)
  }
  if (onEdit) {
    const editBtn = $(`${scope} .pl-edit-btn`)
    if (editBtn) editBtn.addEventListener('click', onEdit)
  }
  if (onDelete) {
    const delBtn = $(`${scope} .pl-delete-btn`)
    if (delBtn) delBtn.addEventListener('click', onDelete)
  }
}
// header 原地编辑：名称/描述 → 输入框，保存调 onSave(name,desc) 返回 Promise
function enterDetailEdit(scope, name, desc, onSave) {
  const meta = $(`${scope} .pl-detail-meta`)
  if (!meta) return
  meta.innerHTML = `
    <div class="pl-detail-edit-form">
      <input type="text" id="pl-edit-name" value="${escapeHtml(name)}" placeholder="歌单名称">
      <textarea id="pl-edit-desc" placeholder="歌单描述（可选）">${escapeHtml(desc || '')}</textarea>
      <div class="pl-detail-edit-btns">
        <button class="pl-detail-save">保存</button>
        <button class="pl-detail-cancel">取消</button>
      </div>
    </div>`
  const nameInp = $('#pl-edit-name'), descInp = $('#pl-edit-desc')
  $(`${scope} .pl-detail-save`).addEventListener('click', async () => {
    const n = nameInp.value.trim(), d = descInp.value.trim()
    if (!n) return toast('歌单名称不能为空')
    try { await onSave(n, d) } catch (e) { toast(`保存失败：${e.message}`) }
  })
  $(`${scope} .pl-detail-cancel`).addEventListener('click', () => {
    // 取消：重新拉取详情刷新（恢复原值）
    const el = $(scope)
    if (el?.dataset.playlistId) openLibPlaylistDetail(el.dataset.playlistId, name)
  })
}
function renderPlaylistGrid(groups) {
  const parts = groups.map((g) => {
    const cards = (g.items || []).map((p) => playlistCardHtml({
      id: p.id, name: p.name, cover: p.img, count: p.total, desc: p.desc,
      playCount: p.play_count ? String(p.play_count) : '',
      playKind: 'net', coverPh: '🎶', dataSrc: p.source,
    })).join('')
    return `<h3 class="platform-group" style="border-left:3px solid var(--accent);padding-left:6px;font-size:14px;color:#555;margin:12px 0 8px">${escapeHtml(g.keyword)}</h3><div class="pl-grid">${cards}</div>`
  })
  $('#pl-status').innerHTML = ''
  $('#pl-grid').innerHTML = parts.join('') || '<div class="empty">无结果</div>'
  // 卡片整体点击 → 进详情
  $$('#pl-grid .pl-card').forEach((card) => card.addEventListener('click', () => openPlaylistDetail(card.dataset.src, card.dataset.id, card.dataset.name)))
  // hover 播放按钮 → 整单播放（网络歌单需先取 square/detail 的歌曲列表）
  bindPlaylistCards('#pl-grid', async (card) => {
    const src = card.dataset.src, id = card.dataset.id, name = card.dataset.name
    const cover = card.querySelector('.pl-cover img')?.src || ''
    toast(`加载《${name}》歌曲列表…`)
    try {
      const d = await fetchJSON(`/api/v1/square/detail?platform=${encodeURIComponent(src)}&id=${encodeURIComponent(id)}`)
      const list = d.detail?.list || []
      playNetPlaylist({ name, cover }, list)
    } catch (err) { toast(`播放失败：${err.message}`) }
  })
}
$$('#pl-platform-tabs .ptab').forEach((t) => t.addEventListener('click', () => {
  $$('#pl-platform-tabs .ptab').forEach((x) => x.classList.toggle('active', x === t))
  plActivePlatform = t.dataset.p
  loadPlaylists()
}))
$('#pl-search-btn').addEventListener('click', async () => {
  const kw = $('#pl-keyword').value.trim()
  if (!kw) return toast('请输入关键词或歌单链接')
  const isLink = /https?:\/\//i.test(kw)
  $('#pl-detail').hidden = true
  $('#pl-home').hidden = false
  $('#pl-status').textContent = isLink ? '解析歌单链接中…' : '搜索中…'
  $('#pl-search-btn').disabled = true
  try {
    if (isLink) {
      const resolved = await fetchJSON(`/api/v1/square/resolve?url=${encodeURIComponent(kw)}`)
      await openPlaylistDetail(resolved.platform, resolved.id, resolved.detail?.info?.name || '分享歌单', resolved)
      return
    }
    const url = `/api/v1/square/search?keyword=${encodeURIComponent(kw)}` + (plActivePlatform ? `&platforms=${plActivePlatform}` : '')
    const d = await fetchJSON(url)
    const groups = (d.results || []).filter((r) => r.ok && r.list.length).map((r) => ({ keyword: PLATFORM_NAME[r.platform] || r.platform, items: r.list }))
    renderPlaylistGrid(groups)
  } catch (err) { $('#pl-status').innerHTML = `<div class="status err">${escapeHtml(err.message)}</div>` }
  finally { $('#pl-search-btn').disabled = false }
})
$('#pl-keyword').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.isComposing) {
    e.preventDefault()
    $('#pl-search-btn').click()
  }
})

async function openPlaylistDetail(platform, id, name, resolved = null) {
  $('#pl-home').hidden = true
  $('#pl-detail').hidden = false
  $('#pl-detail').textContent = `加载 ${name} …`
  // 进详情清空旧创建勾选
  state.selectedForCreate = new Set()
  state.matchMap = new Map()
  state.createMap = new Map()
  updateGlobalCreateBtn()
  try {
    const d = resolved || await fetchJSON(`/api/v1/square/detail?platform=${encodeURIComponent(platform)}&id=${encodeURIComponent(id)}`)
    const list = d.detail?.list || []
    const info = d.detail?.info || {}
    // 设置创建歌单默认名/图/描述（从歌单详情带过来）
    state.createCtx = { name: info.name || name, cover: info.img || '', desc: info.desc || '' }
    state.results = list.map((s) => ({ ...s, platform }))
    // 匹配分组
    const songs = list.map((s) => ({ title: s.name, artist: s.singer, source: platform }))
    const m = await fetchJSON('/api/v1/navidrome/match/songs', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ songs }) })
    const map = new Map(m.results.map((r) => [r.index, r]))
    state.matchMap = new Map()
    state.createMap = new Map()
    const matched = [], unmatched = []
    list.forEach((s, i) => {
      const r = map.get(i)
      const it = { ...s, platform }
      if (r?.matched) {
        state.matchMap.set(rowKey(it), r)
        state.createMap.set(rowKey(it), { libId: r.libId, title: r.libTitle, artist: r.libArtist, platform })
        matched.push(it)
      } else {
        unmatched.push(it)
      }
    })
    $('#pl-status').textContent = ''
    renderPlaylistDetail({ name: info.name || name, cover: info.img, desc: info.desc, platform, matched, unmatched, all: list.map((s) => ({ ...s, platform })) })
  } catch (err) {
    $('#pl-detail').hidden = true
    $('#pl-home').hidden = false
    $('#pl-status').innerHTML = `<div class="status err">${escapeHtml(err.message)}</div>`
  }
}
function renderPlaylistDetail(info) {
  const { name, cover, desc, platform, matched, unmatched, all } = info
  const el = $('#pl-detail')
  // 合并成一栏：按 all 原始顺序，每张卡片标识是否已在曲库
  const cards = (all || [...matched, ...unmatched]).map((it) => {
    const key = rowKey(it)
    const m = state.matchMap.get(key)
    const isMatched = !!m?.matched
    const matchBadge = isMatched
      ? `<span class="ok">✓已在曲库${m.isFuzzy ? ' (模糊)' : ''}</span>`
      : `<span class="muted">未收录</span>`
    const dlBtn = isMatched
      ? `<button class="dl-one disabled" data-key="${key}" disabled title="已在曲库">⬇下载</button>`
      : `<button class="dl-one" data-key="${key}">⬇下载</button>`
    return `<div class="song-card" data-key="${key}">
      <div class="song-card-top">
        <input type="checkbox" class="create-chk" data-key="${key}" data-matched="${isMatched ? 1 : 0}" ${isMatched ? '' : 'style="visibility:hidden"'} title="勾选创建歌单">
        <div class="song-cover-wrap">
          ${coverHtml(it.img, it.name)}
          <div class="song-wave" aria-hidden="true"><i></i><i></i><i></i><i></i></div>
        </div>
        <div class="song-card-info">
          <div class="song-card-title">${escapeHtml(it.name)}</div>
          <div class="song-card-artist">${escapeHtml(it.singer)}${it.albumName ? ' · ' + escapeHtml(it.albumName) : ''}</div>
        </div>
      </div>
      <div class="song-card-bottom">
        <span class="match-col">${matchBadge}</span>
        <div class="song-card-act">
          <button class="preview-btn" data-key="${key}">▶播放</button>
          ${dlBtn}
        </div>
      </div>
    </div>`
  }).join('')
  el.innerHTML = `
    <button id="pl-back" class="back-btn" style="margin-bottom:10px">← 返回歌单列表</button>
    ${playlistDetailHeaderHtml({ cover, name, desc: desc || '', meta: `共 ${matched.length + unmatched.length} 首歌曲 · 已匹配 ${matched.length}` })}
    <div class="toolbar" style="margin:10px 0">
      <button id="pl-select-all-matched" ${matched.length ? '' : 'disabled'}>勾选所有已在曲库</button>
      <span class="muted" style="font-size:12px">共 ${matched.length + unmatched.length} 首 · 已匹配 ${matched.length}</span>
    </div>
    <div class="song-grid">${cards}</div>`
  mountBatchDownload(el, all || [...matched, ...unmatched], { ready: true, matchedKeys: matched.map(rowKey) })
  $('#pl-back').addEventListener('click', () => { $('#pl-detail').hidden = true; $('#pl-home').hidden = false })
  // 批量勾选所有已在曲库的歌曲
  $('#pl-select-all-matched')?.addEventListener('click', () => {
    $$('#pl-detail .create-chk[data-matched="1"]').forEach((cb) => {
      cb.checked = true
      cb.closest('.song-card')?.classList.add('song-card-selected')
      state.selectedForCreate.add(cb.dataset.key)
    })
    updateGlobalCreateBtn()
    toast(`已勾选 ${matched.length} 首已在曲库歌曲`)
  })
  bindDetailHeader('#pl-detail', () => playNetPlaylist({ name, cover }, all || [...matched, ...unmatched]))
  bindSongCardEvents(el)
}

// ---------- 任务中心与全局下载状态 ----------
let dlPollTimer = null
let dlActiveCount = 0
let taskPollVersion = 0
let scrapeJobsCache = []
let activeScrapeJobId = null
let scrapeDetailPage = 1
const SCRAPE_DETAIL_PAGE_SIZE = 20

function renderTaskCenterTab() {
  const downloads = $('#task-download-pane')
  const scrapes = $('#task-scrape-pane')
  const detail = $('#task-scrape-detail')
  if (!downloads || !scrapes || !detail) return
  const scrapeTab = currentSub === 'scrapes'
  const detailOpen = scrapeTab && activeScrapeJobId != null
  downloads.hidden = scrapeTab || detailOpen
  scrapes.hidden = !scrapeTab || detailOpen
  detail.hidden = !detailOpen
}

function startGlobalTasksPolling() {
  if (dlPollTimer) return
  dlPollTimer = setInterval(globalTasksTick, 3000)
  globalTasksTick()
}
async function globalTasksTick() {
  const version = ++taskPollVersion
  let tasks
  try { tasks = (await fetchJSON('/api/v1/tasks')).tasks || [] } catch { return }
  const tasksView = $('#view-tasks').classList.contains('active')
  let scraperJobs = scrapeJobsCache
  if (tasksView && currentSub === 'scrapes') {
    try {
      scraperJobs = (await fetchJSON('/api/v1/music-scraper/jobs')).jobs || []
      scrapeJobsCache = scraperJobs
    } catch { scraperJobs = scrapeJobsCache }
  }
  if (version !== taskPollVersion) return
  dlActiveCount = tasks.filter(task => taskCategory(task) === 'active').length
  const badge = $('#float-dl-badge')
  badge.textContent = dlActiveCount
  badge.hidden = dlActiveCount === 0
  if (tasksView) {
    renderTasksInto('#tasks-list', '#tasks-summary', tasks)
    if (currentSub === 'scrapes') {
      renderScraperTasks(scraperJobs)
      if (activeScrapeJobId) {
        renderScrapeDetail(scraperJobs.find(job => job.id === activeScrapeJobId))
      }
    }
  }
  // 面板打开时才刷新列表
  if ($('#float-dl-panel').classList.contains('show')) {
    renderTasksInto('#float-dl-list', '#float-dl-summary', tasks)
  }
}

function taskCategory(task) {
  if (['failed', 'canceled'].includes(task.status) || Object.values(task.phases ?? {}).some(phase => phase.state === 'failed')) return 'failed'
  if (['pending', 'active'].includes(task.status) || ['pending', 'active'].includes(task.phases?.organize?.state) || ['pending', 'active'].includes(task.phases?.scan?.state)) return 'active'
  return 'done'
}
function taskStageHtml(label, phase) {
  const icons = { pending: '○', active: '◌', completed: '✓', completed_with_warnings: '!', failed: '!', skipped: '–', canceled: '–', unknown: '?' }
  const statuses = { pending: '等待', active: '进行中', completed: '已完成', completed_with_warnings: '完成，有警告', failed: '失败', skipped: '已跳过', canceled: '已取消', unknown: '未确认' }
  const state = Object.hasOwn(icons, phase?.state) ? phase.state : 'unknown'
  return `<span class="task-stage is-${state}"${phase?.reason ? ` title="${escapeHtml(phase.reason)}"` : ''}><span aria-hidden="true">${icons[state]}</span> ${label}<small>${statuses[state]}</small></span>`
}
function taskCardHtml(task) {
  const id = escapeHtml(encodeURIComponent(task.id)), status = task.status
  const downloadActive = status === 'active' || status === 'pending'
  const category = taskCategory(task)
  const phases = task.phases ?? { download: { state: { active: 'active', pending: 'pending', failed: 'failed', canceled: 'canceled', completed: 'completed', completed_with_warnings: 'completed_with_warnings' }[status], progress: task.progress } }
  const progress = typeof phases.download?.progress === 'number' && Number.isFinite(phases.download.progress) ? Math.round(Math.max(0, Math.min(100, phases.download.progress))) : null
  const quality = task.actualQuality || task.requestedQuality
  const qualityLabel = { flac24bit: 'Hi-Res 无损', flac: '无损 FLAC', '320k': '320 kbps', '128k': '128 kbps' }[quality] || quality
  const source = task.actualSourceName || (downloadActive ? '等待确认音源' : '实际音源未记录')
  const detail = [source, qualityLabel ? `${qualityLabel}${task.actualQuality ? '' : '（请求）'}` : '音质未记录'].join(' · ')
  const plannedDirectory = task.scrapeTarget?.dir || task.scrapeDirectory
  const scrapedFile = task.scrapeFilePath || (task.scrapeTargetMode === 'none' ? '仅下载，不整理' : plannedDirectory ? `尚未生成 · ${plannedDirectory}` : '未记录')
  const tagging = phases.organize?.tagging
  const tagStatus = tagging ? { pending: '等待', active: '进行中', completed: '已写入', completed_with_warnings: '有警告', failed: '失败', skipped: '已跳过', canceled: '已取消', unknown: '未确认' }[tagging.state] : ''
  const art = typeof task.imageUrl === 'string' && /^https:\/\//i.test(task.imageUrl) ? task.imageUrl : ''
  let action = downloadActive ? `<button data-cancel="${id}">取消</button>` : ''
  if (['failed','canceled','completed_with_warnings'].includes(status)) action = `<button class="task-primary" data-retry="${id}">重试</button>`
  const notes = [...new Set([task.error, ...(Array.isArray(task.warnings) ? task.warnings : []), ...['organize', 'scan'].flatMap(key => ['failed', 'skipped', 'unknown'].includes(phases[key]?.state) ? [phases[key].reason] : [])].filter(Boolean))]
  const badge = downloadActive ? statusLabel(status) : category === 'failed' && !['failed','canceled'].includes(status) ? '入库未完成' : category === 'active' ? '入库处理中' : statusLabel(status)
  return `<article class="task-card task-item">
    <div class="task-item-head"><span class="task-art" aria-hidden="true">${coverHtml(art, task.name, 'task-cover', 'task-cover-placeholder')}</span><div class="task-copy"><h3>${escapeHtml(task.name)}</h3><p>${escapeHtml(task.singer || '未知歌手')}</p></div><span class="task-state">${escapeHtml(badge)}</span></div>
    <div class="task-metadata"><p class="task-source">下载音源：${escapeHtml(detail)}</p><p class="task-directory">刮削文件：${escapeHtml(scrapedFile)}</p></div>
    ${status === 'active' ? `<div class="task-meter"><progress aria-label="下载进度" max="100"${progress === null ? '' : ` value="${progress}"`}></progress><span>${progress === null ? escapeHtml(phases.download?.reason || '处理中') : `${progress}%`}</span></div>` : ''}
    <div class="task-stages" aria-label="任务阶段">${taskStageHtml('下载', phases.download)}${taskStageHtml('整理 / 标签', phases.organize)}${taskStageHtml('曲库扫描', phases.scan)}</div>
    ${tagStatus ? `<p class="task-tag-status">文件标签：${tagStatus}${tagging.reason ? ` · ${escapeHtml(tagging.reason)}` : ''}</p>` : ''}
    ${notes.length ? `<p class="task-note">${notes.map(escapeHtml).join(' · ')}</p>` : ''}
    <div class="task-item-actions">${action}${category === 'active' ? '' : `<button data-del="${id}">删除记录</button>`}</div>
  </article>`
}
function renderTasksInto(listSel, summarySel, tasks) {
  const container = $(listSel)
  if (!container) return
  const counts = { active: 0, done: 0, failed: 0 }
  for (const task of tasks) counts[taskCategory(task)]++
  const summary = `${tasks.length} 项 · 处理中 ${counts.active} · 完成 ${counts.done} · 未完成 ${counts.failed}`
  if (summarySel && $(summarySel).textContent !== summary) $(summarySel).textContent = summary
  const html = tasks.length ? `<div class="task-card-list">${tasks.map(taskCardHtml).join('')}</div>` : '<div class="tasks-empty"><span aria-hidden="true">↓</span><h3>还没有下载任务</h3><p>从网络添加歌曲后，可以在这里查看下载和整理进度。</p><button type="button" data-discover>去发现音乐</button></div>'
  if (container.taskHtml === html) return
  container.taskHtml = html
  container.innerHTML = html
  container.querySelector('[data-discover]')?.addEventListener('click', () => openSection('search'))

  container.querySelectorAll('[data-retry]').forEach((b) => b.addEventListener('click', () => act(`/api/v1/tasks/${b.dataset.retry}/retry`, 'POST', '已重新入队')))
  container.querySelectorAll('[data-cancel]').forEach((b) => b.addEventListener('click', () => act(`/api/v1/tasks/${b.dataset.cancel}/cancel`, 'POST', '已取消')))
  container.querySelectorAll('[data-del]').forEach((b) => b.addEventListener('click', () => act(`/api/v1/tasks/${b.dataset.del}`, 'DELETE', '已删除')))
}

const SCRAPE_FIELD_LABELS = {
  cover: '歌曲图片', lyrics: '歌词', title: '标题', album: '专辑', artist: '艺人', genre: '流派',
  albumArtist: '专辑艺人', date: '发行日期', trackNumber: '曲目号', trackTotal: '曲目总数',
  discNumber: '碟片号', discTotal: '碟片总数', composer: '作曲', lyricist: '作词', language: '语言',
  isrc: 'ISRC', bpm: 'BPM', compilation: '合辑', publisher: '发行方', copyright: '版权',
  comment: '备注', tags: '标签',
}
const scraperFieldLabel = field => SCRAPE_FIELD_LABELS[field] || field
const scraperResultStatusLabel = status => ({ updated: '已更新', skipped: '已跳过', failed: '失败' }[status] || status)
function taskScrapeCategory(job) {
  if (job.status === 'failed') return 'failed'
  if (job.status === 'running') return 'active'
  return 'done'
}
function taskScrapeProgressHtml(job) {
  return job.status === 'running' && job.total > 0
    ? `<div class="task-meter"><progress aria-label="刮削进度" max="${job.total}" value="${Math.min(job.completed || 0, job.total)}"></progress><span>${job.completed || 0}/${job.total}</span></div>`
    : ''
}
function scrapeSongHtml(result) {
  const changes = Array.isArray(result.changes) ? result.changes : []
  const applied = Array.isArray(result.applied) ? result.applied : []
  const changedHtml = changes.length
    ? `<ul class="task-scrape-changes">${changes.map(change => `<li><span class="change-label">${escapeHtml(scraperFieldLabel(change.field))}</span><span class="change-before">${escapeHtml(change.before ?? '—')}</span><span aria-hidden="true">→</span><span class="change-after">${escapeHtml(change.after ?? '—')}</span></li>`).join('')}</ul>`
    : (applied.length ? `<p class="hint">已处理：${escapeHtml(applied.map(scraperFieldLabel).join('、'))}（与原有标签相同）</p>` : '')
  const matched = result.matched
    ? `<p class="task-scrape-matched">匹配：${escapeHtml([result.matched.platform, result.matched.name, result.matched.singer, result.matched.album].filter(Boolean).join(' · '))}</p>`
    : ''
  const missing = Array.isArray(result.missing) && result.missing.length
    ? `<p class="hint">未获取（保留原值）：${escapeHtml(result.missing.map(scraperFieldLabel).join('、'))}</p>` : ''
  const error = result.error ? `<p class="task-note">${escapeHtml(result.error)}</p>` : ''
  return `<div class="task-scrape-song"><div class="task-scrape-song-head"><span class="task-state">${escapeHtml(scraperResultStatusLabel(result.status))}</span><strong>${escapeHtml(result.fileName || result.path || '未命名')}</strong></div>${matched}${changedHtml}${missing}${error}</div>`
}
function taskScrapeCardHtml(job) {
  const results = Array.isArray(job.results) ? job.results : []
  const fields = (Array.isArray(job.fields) ? job.fields : []).map(scraperFieldLabel).join('、') || '未记录'
  const created = job.createdAt ? new Date(job.createdAt).toLocaleString('zh-CN', { hour12: false }) : ''
  const statusText = job.status === 'running' ? '进行中' : job.status === 'failed' ? '失败' : '完成'
  return `<article class="task-card task-item task-scrape-card">
    <div class="task-item-head"><span class="task-art" aria-hidden="true">🎵</span><div class="task-copy"><h3>音乐刮削 · ${job.total || results.length || 0} 首</h3><p>${escapeHtml(job.root || '')}${created ? ` · ${escapeHtml(created)}` : ''}</p></div><span class="task-state">${escapeHtml(statusText)}</span></div>
    <p class="task-scrape-meta">刮削内容：${escapeHtml(fields)}</p>
    <p class="task-scrape-meta">总数 ${job.total || 0} · 已更新 ${job.updated || 0} · 跳过 ${job.skipped || 0} · 失败 ${job.failed || 0}${job.error ? ` · ${escapeHtml(job.error)}` : ''}</p>
    ${taskScrapeProgressHtml(job)}
    <div class="task-item-actions"><button type="button" class="task-primary" data-scrape-detail="${escapeHtml(job.id)}">查看详情</button></div>
  </article>`
}
function renderScraperTasks(jobs) {
  const container = $('#task-scrape-list')
  if (!container) return
  const list = Array.isArray(jobs) ? jobs : []
  scrapeJobsCache = list
  const summary = $('#task-scrape-summary')
  if (summary) {
    const counts = { active: 0, done: 0, failed: 0 }
    for (const job of list) counts[taskScrapeCategory(job)]++
    summary.textContent = `${list.length} 个任务 · 处理中 ${counts.active} · 完成 ${counts.done} · 失败 ${counts.failed}`
  }
  const html = list.length
    ? `<div class="task-card-list">${list.map(taskScrapeCardHtml).join('')}</div>`
    : '<div class="tasks-empty"><h3>还没有刮削任务</h3><p>在「音乐刮削」选择目录或歌曲后，可以在这里查看历史记录和每首歌的标签变更。</p></div>'
  if (container.taskHtml === html) return
  container.taskHtml = html
  container.innerHTML = html
  container.querySelectorAll('[data-scrape-detail]').forEach(button => {
    button.addEventListener('click', () => openScrapeDetail(button.dataset.scrapeDetail))
  })
}
function closeScrapeDetail() {
  activeScrapeJobId = null
  scrapeDetailPage = 1
  renderTaskCenterTab()
  void globalTasksTick()
}
function openScrapeDetail(id) {
  activeScrapeJobId = id
  scrapeDetailPage = 1
  renderTaskCenterTab()
  renderScrapeDetail(scrapeJobsCache.find(job => job.id === id))
  void globalTasksTick()
}
function renderScrapeDetail(job) {
  const detail = $('#task-scrape-detail')
  if (!detail) return
  if (!job) {
    const html = '<div class="task-scrape-detail-head"><button type="button" id="task-scrape-back" class="back-btn">← 返回刮削任务</button><h2>刮削任务详情</h2></div><div class="empty">任务不存在或仍在加载…</div>'
    if (detail.taskHtml === html) return
    detail.taskHtml = html
    detail.innerHTML = html
    detail.querySelector('#task-scrape-back')?.addEventListener('click', closeScrapeDetail)
    return
  }
  const results = (Array.isArray(job.results) ? [...job.results] : []).sort((a, b) => (a.order || 0) - (b.order || 0))
  const pages = Math.max(1, Math.ceil(results.length / SCRAPE_DETAIL_PAGE_SIZE))
  scrapeDetailPage = Math.min(Math.max(1, scrapeDetailPage), pages)
  const start = (scrapeDetailPage - 1) * SCRAPE_DETAIL_PAGE_SIZE
  const pageResults = results.slice(start, start + SCRAPE_DETAIL_PAGE_SIZE)
  const fields = (Array.isArray(job.fields) ? job.fields : []).map(scraperFieldLabel).join('、') || '未记录'
  const created = job.createdAt ? new Date(job.createdAt).toLocaleString('zh-CN', { hour12: false }) : ''
  const statusText = job.status === 'running' ? '进行中' : job.status === 'failed' ? '失败' : '完成'
  const pending = job.status === 'running' || (job.completed || 0) < (job.total || 0)
  const songs = pageResults.length
    ? pageResults.map(scrapeSongHtml).join('')
    : `<div class="empty">${pending ? '任务仍在处理中，暂时没有歌曲结果。' : '这次任务没有生成歌曲结果。'}</div>`
  const pagination = results.length
    ? `<div class="task-scrape-pagination"><button type="button" data-scrape-page="prev"${scrapeDetailPage <= 1 ? ' disabled' : ''}>上一页</button><span>第 ${scrapeDetailPage} / ${pages} 页 · 共 ${results.length} 首</span><button type="button" data-scrape-page="next"${scrapeDetailPage >= pages ? ' disabled' : ''}>下一页</button></div>`
    : ''
  const html = `<div class="task-scrape-detail-head"><button type="button" id="task-scrape-back" class="back-btn">← 返回刮削任务</button><div class="task-scrape-detail-title"><h2>刮削任务详情</h2><span class="task-state">${escapeHtml(statusText)}</span></div></div>
    <article class="task-card task-item task-scrape-job">
      <div class="task-item-head"><span class="task-art" aria-hidden="true">🎵</span><div class="task-copy"><h3>音乐刮削 · ${job.total || results.length || 0} 首</h3><p>${escapeHtml(job.root || '')}${created ? ` · ${escapeHtml(created)}` : ''}</p></div><span class="task-state">${escapeHtml(statusText)}</span></div>
      <p class="task-scrape-meta">刮削内容：${escapeHtml(fields)}</p>
      <p class="task-scrape-meta">总数 ${job.total || 0} · 已更新 ${job.updated || 0} · 跳过 ${job.skipped || 0} · 失败 ${job.failed || 0}</p>
      ${taskScrapeProgressHtml(job)}
      ${job.error ? `<p class="task-note">${escapeHtml(job.error)}</p>` : ''}
    </article>
    ${pending ? '<p class="hint">任务仍在处理中，歌曲结果会持续更新。</p>' : ''}
    <div class="task-scrape-songs">${songs}</div>
    ${pagination}`
  if (detail.taskHtml === html) return
  detail.taskHtml = html
  detail.innerHTML = html
  detail.querySelector('#task-scrape-back')?.addEventListener('click', closeScrapeDetail)
  detail.querySelectorAll('[data-scrape-page]').forEach(button => {
    if (button.disabled) return
    button.addEventListener('click', () => {
      scrapeDetailPage += button.dataset.scrapePage === 'next' ? 1 : -1
      renderScrapeDetail(job)
    })
  })
}
$('#task-scrape-refresh')?.addEventListener('click', () => { void globalTasksTick() })

async function act(url, method, okMsg, refresh = globalTasksTick) {
  try { await fetchJSON(url, { method }); toast(okMsg); refresh() }
  catch (err) { toast(err.message) }
}

function statusLabel(s) {
  return { pending: '等待', active: '下载中', completed: '完成', completed_with_warnings: '完成(有警告)', failed: '失败', canceled: '已取消' }[s] || s
}

// 悬浮球交互
function toggleFloatPanel(name) {
  const dlPanel = $('#float-dl-panel')
  const crPanel = $('#float-create-panel')
  const target = name === 'download' ? dlPanel : crPanel
  const other = name === 'download' ? crPanel : dlPanel
  const wasShow = target.classList.contains('show')
  other.classList.remove('show')
  target.classList.toggle('show', !wasShow)
  $('#float-backdrop').classList.toggle('show', !wasShow)
  if (!wasShow && name === 'download') globalTasksTick()
  if (!wasShow && name === 'create') renderCreatePanel()
}
$('#float-dl-ball').addEventListener('click', () => openSection('tasks'))
$('#float-create-ball').addEventListener('click', () => {
  if (state.selectedForCreate.size === 0) return
  toggleFloatPanel('create')
})
$('#float-backdrop').addEventListener('click', () => {
  $('#float-dl-panel').classList.remove('show')
  $('#float-create-panel').classList.remove('show')
  $('#float-backdrop').classList.remove('show')
})
document.addEventListener('click', (e) => {
  if (e.target.closest('[data-close]')) {
    const panel = e.target.closest('.float-panel')
    if (panel) panel.classList.remove('show')
    $('#float-backdrop').classList.remove('show')
  }
})

// ---------- 全局播放器 + 播放队列 ----------
// playQueue 统一两种来源：nav=Navidrome 库内歌曲（/stream/:id 直播），net=网络音源（/preview 取链）
// 单首播放 = 长度为 1 的队列。整单播放 = 塞入全部歌曲后从第一首开始，ended 自动切下一首。
let playQueue = []
let playIndex = -1
let currentPreview = null
let playbackRequest = 0 // 失效旧取链请求，避免快速切歌后覆盖当前媒体
// 当前播放歌单元信息（队列面板顶部展示：封面+名称）
let currentPlaylist = { cover: '', name: '' }
// 播放/暂停 SVG 图标（主播放键切换）
const PLAY_ICON = '<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>'
const PAUSE_ICON = '<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><path d="M6 5h4v14H6zM14 5h4v14h-4z"/></svg>'
function setPlayIcon(playing) {
  const icon = playing ? PAUSE_ICON : PLAY_ICON
  $('#gp-play').innerHTML = icon
  // 同步队列面板大封面的播放按钮
  const qBtn = document.querySelector('.queue-now-play')
  if (qBtn) qBtn.innerHTML = icon
}
// 循环模式：order=顺序(播完停止) / single=单曲循环(重播当前) / random=随机播放(随机选一首)。仅当前队列作用域。
let loopMode = 'order'
// 线性 SVG 图标（顺序/单曲/随机），非顺序态在按钮上显示激活色
const LOOP_SVG = {
  order: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M17 2l4 4-4 4"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/><path d="M7 22l-4-4 4-4"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/></svg>',
  single: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M17 2l4 4-4 4"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/><path d="M7 22l-4-4 4-4"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/><text x="12" y="15" font-size="9" fill="currentColor" stroke="none" text-anchor="middle" font-weight="600">1</text></svg>',
  random: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M16 3h5v5"/><path d="M4 20L21 3"/><path d="M21 16v5h-5"/><path d="M15 15l6 6"/><path d="M4 4l5 5"/></svg>',
}
const LOOP_MODES = [
  { key: 'order', title: '顺序播放' },
  { key: 'single', title: '单曲循环' },
  { key: 'random', title: '随机播放' },
]
// 试听中卡片状态：rid = platform:songmid = 卡片 data-key，直接定位
function setPlayingCard(rid) {
  document.querySelectorAll('.song-card.playing').forEach((c) => c.classList.remove('playing', 'paused'))
  if (rid) document.querySelector(`.song-card[data-key="${rid}"]`)?.classList.add('playing')
}
function resetPlayerCover() { $('#gp-icon').innerHTML = fallbackArt('音乐岛', 'song-card-icon') }
// 所有来源共用一个持久 video 节点；实际轨道决定是否展示画面（音频仍显示封面）。
function setVideoPresentation(visible) {
  const media = $('#global-audio')
  media.hidden = !visible
  $('#queue-panel').classList.toggle('has-video', visible)
}
function updateVideoPresentation() {
  const media = $('#global-audio')
  const visible = !!media.videoWidth && !!media.getAttribute('src')
  const wasVisible = !media.hidden
  setVideoPresentation(visible)
  if (visible && !wasVisible && !$('#now-playing').open) showQueuePanel()
}
// 广播电台直播流：销毁 hls 实例，避免流泄漏
function destroyHls() {
  if (window._radioHls) { try { window._radioHls.destroy() } catch { /* noop */ } window._radioHls = null }
}
// 直播流 UI：进度条置灰/恢复
function setRadioLiveUI(live) {
  const progress = $('#gp-progress')
  if (!progress) return
  progress.classList.toggle('disabled', !!live)
}
// 流失效重试：重新取流地址(key 过期) 再播
async function retryRadioStream(slug) {
  const request = playbackRequest
  try {
    const s = await fetchJSON(`/api/v1/radio5/stream/${encodeURIComponent(slug)}`)
    if (request !== playbackRequest) return
    const audio = $('#global-audio')
    destroyHls()
    if (window.Hls && Hls.isSupported()) {
      const hls = new Hls()
      window._radioHls = hls
      hls.loadSource(s.streamUrl)
      hls.attachMedia(audio)
      hls.on(Hls.Events.ERROR, (_e, data) => {
        if (data.fatal) { toast('电台流播放失败'); stopPlayer() }
      })
      audio.play().catch(() => {})
    } else {
      audio.src = s.streamUrl
      audio.play().catch(() => {})
    }
  } catch {
    if (request === playbackRequest) { toast('重试取流失败'); stopPlayer() }
  }
}
function clearLibSongHighlight() { document.querySelector('.lib-song-card.playing')?.classList.remove('playing') }

// 启动队列：清空 → 塞入 items → 从第一首播。新队列重置循环模式为顺序（仅当前队列作用域）
function startQueue(items, plInfo) {
  if (!items?.length) { toast('歌单内暂无歌曲'); return }
  playQueue = items.slice()
  playIndex = 0
  loopMode = 'order'
  // 队列面板顶部歌单元信息：传入则用，否则用第一首的封面/标题
  currentPlaylist = plInfo || { cover: items[0]?.cover || '', name: items[0]?.label || '' }
  updateLoopBtn()
  playCurrent()
  renderQueuePanel()
}
// 播放当前队列项（按来源取流）
async function playCurrent() {
  const item = playQueue[playIndex]
  if (!item) return
  const request = ++playbackRequest
  const audio = $('#global-audio')
  const box = $('#global-player')
  const [trackTitle, ...trackArtist] = item.label.split(' - ')
  $('#gp-title').textContent = trackTitle
  $('#gp-sub').textContent = trackArtist.join(' - ') || (playQueue.length > 1 ? `${playIndex + 1} / ${playQueue.length} · 播放列表` : '试听')
  $('#gp-icon').innerHTML = coverHtml(item.cover, trackTitle)
  box.hidden = false
  audio.onerror = null // 先清旧 onerror，避免清空 src 中断旧流时误触发「播放失败」
  audio.pause()
  destroyHls()
  audio.removeAttribute('src')
  audio.load()
  setVideoPresentation(false)
  $('#gp-progress-fill').style.width = '0%'
  $('#gp-current').textContent = '0:00'
  $('#gp-duration').textContent = '0:00'
  audio.dataset.proxyTried = ''
  // 上一首 HLS 已销毁，重置电台重试标志。
  audio.dataset.radioRetry = ''
  setRadioLiveUI(false)
  renderQueuePanel() // 同步队列面板当前项高亮
  if (item.kind === 'radio') {
    // 广播电台直播流：HLS(m3u8) 用 hls.js，mp3 直链用原生 audio
    audio.dataset.rid = `radio:${item.slug || item.streamUrl}`
    audio.dataset.proxyTried = 'done'
    setRadioLiveUI(true) // 直播流：进度条置灰
    if (item.isHls && window.Hls && Hls.isSupported()) {
      destroyHls()
      const hls = new Hls()
      window._radioHls = hls
      hls.loadSource(item.streamUrl)
      hls.attachMedia(audio)
      hls.on(Hls.Events.ERROR, (_e, data) => {
        if (data.fatal) {
          // 致命错误：流失效(key过期等)，重取一次
          if (!audio.dataset.radioRetry && item.slug) {
            audio.dataset.radioRetry = '1'
            retryRadioStream(item.slug)
          } else {
            toast('电台流播放失败')
            stopPlayer()
          }
        }
      })
      audio.play().catch(() => toast('播放失败，可能流已失效'))
    } else {
      // 非 HLS 或 Safari 原生支持 m3u8 / mp3 直链
      audio.src = item.streamUrl
      audio.play().catch(() => toast('播放失败，可能流已失效'))
      audio.onerror = () => {
        if (!audio.dataset.radioRetry && item.slug) {
          audio.dataset.radioRetry = '1'
          retryRadioStream(item.slug)
        } else { toast('电台流播放失败'); stopPlayer() }
      }
    }
  } else if (item.kind === 'nav') {
    // Navidrome 库内：/stream/:id 直播，无需 preview 代理重试
    audio.src = `/api/v1/navidrome/stream/${encodeURIComponent(item.id)}`
    audio.dataset.rid = `lib:${item.id}`
    audio.dataset.proxyTried = 'done'
    audio.play().catch(() => toast('播放失败，可能 Navidrome 未连接'))
    audio.onerror = () => { toast('播放失败，可能 Navidrome 未连接') }
  } else {
    // 网络音源：/preview 取 128k 直链
    try {
      const r = await fetchJSON('/api/v1/preview', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ platform: item.platform, musicInfo: item.musicInfo, quality: '128k' }),
      })
      if (request !== playbackRequest) return
      audio.src = r.url
      audio.dataset.rid = `${item.platform}:${item.musicInfo.songmid}`
      currentPreview = { platform: item.platform, musicInfo: item.musicInfo, label: item.label }
      await audio.play().catch(() => {})
      if (request !== playbackRequest) return
      // 直链失败：切流式代理重试一次
      audio.onerror = () => {
        if (audio.dataset.proxyTried === 'done' || !audio.src) return
        if (audio.dataset.proxyTried === '1') {
          audio.dataset.proxyTried = 'done'
          return // 代理也失败：静默，靠 onended 跳下一首
        }
        audio.dataset.proxyTried = '1'
        const directUrl = audio.src
        audio.src = `/api/v1/preview/proxy?url=${encodeURIComponent(directUrl)}`
        audio.play().catch(() => { /* 静默 */ })
      }
    } catch {
      // 只推进当前请求；旧请求失败不能跳过新选中的媒体。
      if (request === playbackRequest) advanceQueue()
    }
  }
}
// 切下一首（onended 触发），按 loopMode：
//   order=顺序(越界停止) / single=单曲循环(重播当前) / random=随机播放(随机选一首，避免重复当前)
function advanceQueue() {
  if (loopMode === 'single' && playQueue.length) {
    const audio = $('#global-audio')
    audio.currentTime = 0
    audio.play().catch(() => {})
    return
  }
  if (loopMode === 'random' && playQueue.length > 1) {
    let next = playIndex
    while (next === playIndex) next = Math.floor(Math.random() * playQueue.length)
    playIndex = next
    playCurrent()
    return
  }
  playIndex++
  if (playIndex < playQueue.length) playCurrent()
  else if (loopMode === 'random' && playQueue.length) { playIndex = Math.floor(Math.random() * playQueue.length); playCurrent() }
  else stopPlayer()
}
// 上一首：index--，越界到末首
function playPrev() {
  if (!playQueue.length) return
  playIndex--
  if (playIndex < 0) playIndex = playQueue.length - 1
  playCurrent()
}
// 下一首（手动触发，不区分单曲循环）：越界按 loopMode 处理
function playNext() {
  if (!playQueue.length) return
  if (loopMode === 'random' && playQueue.length > 1) {
    let next = playIndex
    while (next === playIndex) next = Math.floor(Math.random() * playQueue.length)
    playIndex = next
    playCurrent()
    return
  }
  playIndex++
  if (playIndex < playQueue.length) playCurrent()
  else if (loopMode === 'list' || loopMode === 'random') { playIndex = 0; playCurrent() }
  else stopPlayer()
}
// 循环模式按钮：点击循环切档 order→single→random→order
function cycleLoopMode() {
  const idx = LOOP_MODES.findIndex((m) => m.key === loopMode)
  loopMode = LOOP_MODES[(idx + 1) % LOOP_MODES.length].key
  updateLoopBtn()
  toast(LOOP_MODES.find((m) => m.key === loopMode).title)
}
// 同步所有循环按钮（详情 header .pl-loop-btn + 播放条 #gp-loop-btn）图标/标题
// 同步所有循环按钮（详情 header .pl-loop-btn + 播放条 #gp-loop-btn）SVG 图标/标题/激活态
function updateLoopBtn() {
  const m = LOOP_MODES.find((x) => x.key === loopMode)
  const active = loopMode !== 'order' // 非顺序态显示激活色
  const apply = (el) => {
    el.innerHTML = LOOP_SVG[loopMode]
    el.title = m.title
    el.classList.toggle('active', active)
  }
  document.querySelectorAll('.pl-loop-btn').forEach(apply)
  const gp = $('#gp-loop-btn')
  if (gp) apply(gp)
}
function stopPlayer() {
  const audio = $('#global-audio')
  ++playbackRequest
  audio.onerror = null
  audio.pause()
  destroyHls()
  audio.removeAttribute('src')
  audio.load()
  audio.dataset.rid = ''
  audio.dataset.proxyTried = ''
  audio.dataset.radioRetry = ''
  setVideoPresentation(false)
  setRadioLiveUI(false)
  $('#gp-title').textContent = '未播放'
  $('#gp-sub').textContent = '试听'
  resetPlayerCover()
  setPlayingCard(null)
  clearLibSongHighlight()
  setPlayIcon(false)
  $('#gp-progress-fill').style.width = '0%'
  $('#gp-current').textContent = '0:00'
  $('#gp-duration').textContent = '0:00'
}

// 单首试听（网络音源，热榜歌曲/热榜歌单详情用）
// 已有队列时插到当前播放歌曲后面并播放（不替换队列）；无队列则新建单曲队列
async function previewSong(platform, musicInfo, label) {
  const audio = $('#global-audio')
  const rid = `${platform}:${musicInfo.songmid}`
  if (audio.dataset.rid === rid && audio.src) { togglePlay(); return }
  const item = { kind: 'net', platform, musicInfo, label: label || `${musicInfo.name} - ${musicInfo.singer}`, cover: musicInfo.img }
  if (playQueue.length) { playQueue.splice(playIndex + 1, 0, item); playIndex++; playCurrent() }
  else startQueue([item])
}
// 单首播放（Navidrome 库内歌曲，曲库歌曲/歌单详情用）
// 已有队列时插到当前播放歌曲后面并播放（不替换队列）；无队列则新建单曲队列
function playLibSong(song) {
  const audio = $('#global-audio')
  const rid = `lib:${song.id}`
  if (audio.dataset.rid === rid && audio.src) { togglePlay(); return }
  Array.from(document.querySelectorAll('.lib-song-card')).forEach((r) => r.classList.toggle('playing', r.dataset.id === song.id))
  const item = { kind: 'nav', id: song.id, label: `${song.title} - ${song.artist}`, song, cover: song.coverArt ? `/api/v1/navidrome/cover/${encodeURIComponent(song.coverArt)}` : '' }
  if (playQueue.length) { playQueue.splice(playIndex + 1, 0, item); playIndex++; playCurrent() }
  else startQueue([item])
}
// 整单播放（Navidrome 歌单）
function playLibPlaylist(playlist, songs) {
  if (!songs?.length) { toast('歌单内暂无歌曲'); return }
  const cover = playlist.cover || (songs[0]?.coverArt ? `/api/v1/navidrome/cover/${encodeURIComponent(songs[0].coverArt)}` : '')
  startQueue(songs.map((s) => ({ kind: 'nav', id: s.id, label: `${s.title} - ${s.artist}`, song: s, cover: s.coverArt ? `/api/v1/navidrome/cover/${encodeURIComponent(s.coverArt)}` : '' })), { cover, name: playlist.name || '曲库歌单' })
}
// 整单播放（网络歌单）
function playNetPlaylist(playlist, songs) {
  if (!songs?.length) { toast('歌单内暂无歌曲'); return }
  startQueue(songs.map((s) => ({ kind: 'net', platform: s.source, musicInfo: s, label: `${s.name} - ${s.singer}`, cover: s.img })), { cover: playlist.cover || '', name: playlist.name || '网络歌单' })
}

// ---------- 播放队列面板 ----------
function renderQueuePanel() {
  const panel = $('#queue-content')
  if (!panel) return
  if (!playQueue.length) { panel.innerHTML = '<div class="queue-empty">队列为空</div>'; return }
  // 头部展示当前正在播放的歌曲（非歌单）：大封面 + 左上"正在播放" + 左下播放按钮
  const now = playQueue[playIndex] || playQueue[0]
  const [nowTitle, ...nowRest] = (now?.label || '').split(' - ')
  const nowArtist = nowRest.join(' - ')
  const isPlaying = !$('#global-audio')?.paused
  const cover = coverHtml(now?.cover, nowTitle, 'queue-now-cover', 'queue-now-cover-ph')
  const items = playQueue.map((it, i) => {
    const [title, ...rest] = (it.label || '').split(' - ')
    const artist = rest.join(' - ')
    const cur = i === playIndex ? 'current' : ''
    return `<div class="queue-item ${cur}" data-idx="${i}">
      <span class="queue-idx">${i === playIndex ? '▶' : (i + 1)}</span>
      ${coverHtml(it.cover, title, 'queue-item-cover', 'queue-item-cover-ph')}
      <div class="queue-item-info">
        <div class="queue-item-title">${escapeHtml(title)}</div>
        ${artist ? `<div class="queue-item-artist">${escapeHtml(artist)}</div>` : ''}
      </div>
    </div>`
  }).join('')
  panel.innerHTML = `
    <div class="queue-head">
      <div class="queue-now-cover-wrap">
        ${cover}
        <div class="queue-now-badge">正在播放</div>
        <button class="queue-now-play" title="播放/暂停">${isPlaying ? PAUSE_ICON : PLAY_ICON}</button>
      </div>
      <div class="queue-now-info">
        <div class="queue-now-title">${escapeHtml(nowTitle)}</div>
        <div class="queue-now-artist">${escapeHtml(nowArtist)}</div>
        <div class="queue-now-sub">${playQueue.length} 首 · 当前第 ${playIndex + 1} 首 <button class="queue-clear-btn" title="清空队列">清空</button></div>
      </div>
    </div>
    <div class="queue-list">${items}</div>`
  // 点击列表项跳播
  panel.querySelectorAll('.queue-item').forEach((it) => it.addEventListener('click', () => {
    const idx = Number(it.dataset.idx)
    if (idx === playIndex) return
    playIndex = idx
    playCurrent()
  }))
  panel.querySelector('.queue-now-play')?.addEventListener('click', (e) => { e.stopPropagation(); togglePlay() })
  // 清空队列
  panel.querySelector('.queue-clear-btn')?.addEventListener('click', (e) => {
    e.stopPropagation()
    if (!confirm('确定清空播放队列？')) return
    playQueue = []; playIndex = -1; stopPlayer(); renderQueuePanel(); toast('队列已清空')
  })
}
function showQueuePanel() {
  document.body.classList.add('queue-open')
  $('#queue-panel').classList.add('show')
  // 移动端才显示遮罩（PC 端 CSS 已隐藏 backdrop）
  if (window.innerWidth <= 768) $('#queue-backdrop').classList.add('show')
  renderQueuePanel()
}
function hideQueuePanel() {
  document.body.classList.remove('queue-open')
  $('#queue-panel').classList.remove('show')
  $('#queue-backdrop').classList.remove('show')
}
function toggleQueuePanel() {
  if (!$('#queue-panel').classList.contains('show')) showQueuePanel()
  else hideQueuePanel()
}
$('#gp-queue-btn').addEventListener('click', toggleQueuePanel)
$('#queue-backdrop').addEventListener('click', hideQueuePanel)
$('#gp-loop-btn').addEventListener('click', cycleLoopMode)
updateLoopBtn() // 初始化播放条循环按钮图标

// 播放/暂停 + 进度条 + 时间
function togglePlay() {
  const audio = $('#global-audio')
  if (!audio.src) return
  if (audio.paused) { audio.play().catch(() => {}); setPlayIcon(true) }
  else { audio.pause(); setPlayIcon(false) }
}
function fmtTime(s) {
  if (!s || isNaN(s)) return '0:00'
  const m = Math.floor(s / 60)
  const sec = Math.floor(s % 60)
  return `${m}:${sec < 10 ? '0' : ''}${sec}`
}
// 歌单播放时长：单曲按 3.9 分钟，count*3.9 分钟 → "X小时Y分" / "Y分"
function fmtPlayDuration(count) {
  let mins = Math.round(count * 3.9) // 59.9 → 60 进位
  if (mins < 60) return `${mins}分`
  const h = Math.floor(mins / 60)
  const m = mins % 60
  return `${h}小时${m}分`
}
const _audio = document.querySelector('#global-audio')
$('#gp-play').addEventListener('click', togglePlay)
$('#gp-prev').addEventListener('click', playPrev)
$('#gp-next').addEventListener('click', playNext)
_audio.addEventListener('play', () => { setPlayIcon(true); document.querySelector('.song-card.playing')?.classList.remove('paused') })
_audio.addEventListener('pause', () => { setPlayIcon(false); if (_audio.src) document.querySelector('.song-card.playing')?.classList.add('paused') })
const progressBar = $('#gp-progress')
function syncPlaybackProgress() {
  const duration = Number.isFinite(_audio.duration) && _audio.duration > 0 ? _audio.duration : 0
  const position = duration ? Math.min(duration, _audio.currentTime) : 0
  $('#gp-current').textContent = fmtTime(position)
  $('#gp-duration').textContent = fmtTime(duration)
  $('#gp-progress-fill').style.width = `${duration ? position / duration * 100 : 0}%`
  progressBar.setAttribute('aria-valuemax', String(duration))
  progressBar.setAttribute('aria-valuenow', String(position))
  progressBar.setAttribute('aria-valuetext', `${fmtTime(position)} / ${fmtTime(duration)}`)
  progressBar.setAttribute('aria-disabled', String(!duration))
}
_audio.addEventListener('timeupdate', syncPlaybackProgress)
_audio.addEventListener('durationchange', syncPlaybackProgress)
_audio.addEventListener('emptied', syncPlaybackProgress)
_audio.addEventListener('loadedmetadata', () => {
  syncPlaybackProgress()
  updateVideoPresentation()
})
_audio.addEventListener('resize', updateVideoPresentation)
_audio.addEventListener('emptied', () => setVideoPresentation(false))
// 队列自动推进：播完一首切下一首，队列末尾则停止
_audio.addEventListener('ended', () => { advanceQueue() })
function seekPlayback(position) {
  const duration = _audio.duration
  if (Number.isFinite(duration) && duration > 0 && Number.isFinite(position)) {
    _audio.currentTime = Math.max(0, Math.min(duration, position))
  }
}
progressBar.addEventListener('click', (e) => {
  const rect = progressBar.getBoundingClientRect()
  if (rect.width > 0) seekPlayback((e.clientX - rect.left) / rect.width * _audio.duration)
})
progressBar.addEventListener('keydown', (e) => {
  const positions = {
    ArrowLeft: _audio.currentTime - 5, ArrowDown: _audio.currentTime - 5,
    ArrowRight: _audio.currentTime + 5, ArrowUp: _audio.currentTime + 5,
    Home: 0, End: _audio.duration,
  }
  if (!Object.hasOwn(positions, e.key)) return
  e.preventDefault()
  seekPlayback(positions[e.key])
})

// ---------- 创建歌单悬浮球（步骤6完整实现，先加桩）----------
function updateGlobalCreateBtn() {
  const n = state.selectedForCreate.size
  const ball = $('#float-create-ball')
  $('#float-create-badge').textContent = n
  $('#float-create-badge').hidden = n === 0
  ball.classList.toggle('disabled', n === 0)
}
function renderCreatePanel() {
  const items = state.results.filter((it) => state.selectedForCreate.has(rowKey(it)))
  const rows = items.map((it) => `<tr><td>${escapeHtml(it.name)}</td><td>${escapeHtml(it.singer)}</td><td>${escapeHtml(PLATFORM_NAME[it.platform] || it.platform)}</td></tr>`).join('')
  const ctx = state.createCtx || { name: '', cover: '', desc: '' }
  const defaultName = ctx.name || ''
  const defaultDesc = ctx.desc || ''
  const coverImg = ctx.cover
    ? `<img src="${escapeHtml(ctx.cover)}" style="width:48px;height:48px;border-radius:8px;object-fit:cover;margin-right:10px" onerror="this.style.display='none'">`
    : ''
  $('#float-create-panel').innerHTML = `
    <div class="float-panel-head"><b>✅ 创建 Navidrome 歌单（${items.length} 首）</b><button class="float-panel-close" data-close>×</button></div>
    <div style="display:flex;align-items:center;margin-bottom:10px">${coverImg}
      <input type="text" id="create-pl-name" placeholder="歌单名称" class="name-in" value="${escapeHtml(defaultName)}">
    </div>
    <input type="text" id="create-pl-desc" placeholder="歌单描述（可选）" class="name-in" style="width:100%;margin-bottom:10px" value="${escapeHtml(defaultDesc)}">
    <div style="max-height:200px;overflow-y:auto;margin-bottom:10px"><table class="card"><thead><tr><th>歌曲</th><th>歌手</th><th>平台</th></tr></thead><tbody>${rows}</tbody></table></div>
    <button id="create-pl-btn" class="create-btn">创建 Navidrome 歌单</button>`
  $('#create-pl-btn').addEventListener('click', async () => {
    const name = $('#create-pl-name').value.trim()
    if (!name) return toast('请输入歌单名称')
    const desc = $('#create-pl-desc').value.trim()
    const ids = items.map((it) => state.createMap.get(rowKey(it))?.libId).filter(Boolean)
    if (!ids.length) return toast('无有效歌曲')
    try {
      const d = await fetchJSON('/api/v1/navidrome/playlist/create', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, song_ids: ids, desc: desc || undefined }),
      })
      toast(`歌单「${name}」已创建（${d.songCount} 首）`)
      state.selectedForCreate.clear()
      $$('.create-chk').forEach((cb) => { cb.checked = false; cb.closest('.song-card')?.classList.remove('song-card-selected') })
      updateGlobalCreateBtn()
      $('#float-create-panel').classList.remove('show')
      $('#float-backdrop').classList.remove('show')
    } catch (err) { toast(`创建失败：${err.message}`) }
  })
}
updateGlobalCreateBtn()


// ---------- 音源管理 ----------
$('#refresh-sources').addEventListener('click', loadSources)

$('#src-url-btn').addEventListener('click', async () => {
  const url = $('#src-url').value.trim()
  const name = $('#src-url-name').value.trim()
  if (!url) return toast('请输入 URL')
  $('#src-url-btn').disabled = true
  try {
    const r = await fetchJSON('/api/v1/sources/import/url', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url, name: name || undefined }),
    })
    toast(r.reused ? `相同脚本已存在：${r.name}` : `已添加音源：${r.name}`)
    $('#src-url').value = ''; $('#src-url-name').value = ''
    loadSources()
  } catch (err) { toast(`导入失败: ${err.message}`) }
  finally { $('#src-url-btn').disabled = false }
})

$('#src-file-btn').addEventListener('click', async () => {
  const f = $('#src-file').files[0]
  if (!f) return toast('请选择 .js 文件')
  const fd = new FormData()
  fd.append('file', f)
  $('#src-file-btn').disabled = true
  try {
    const resp = await fetch('/api/v1/sources/upload', { method: 'POST', body: fd })
    const data = await resp.json().catch(() => ({}))
    if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`)
    toast(data.reused ? `相同脚本已存在：${data.name}` : `已添加音源：${data.name}`)
    $('#src-file').value = ''
    loadSources()
  } catch (err) { toast(`上传失败: ${err.message}`) }
  finally { $('#src-file-btn').disabled = false }
})

async function loadSources() {
  try {
    const r = await fetchJSON('/api/v1/sources')
    renderSources(r.sources || [])
  } catch (err) {
    $('#sources').innerHTML = `<div class="empty">加载失败: ${escapeHtml(err.message)}</div>`
  }
}

function renderSources(sources) {
  $('#sources-summary').textContent = `共 ${sources.length} 个音源`
  if (!sources.length) { $('#sources').innerHTML = '<div class="empty">暂无音源，请从上方导入</div>'; return }
  const container = $('#sources')
  container.innerHTML = ''
  for (const s of sources) {
    const card = document.createElement('div')
    card.className = 'src-card'
    const platforms = (s.platforms || []).map((p) =>
      `<span class="badge q">${escapeHtml(p.platform)}: ${escapeHtml(p.qualitys.join('/') || p.actions.join('/'))}</span>`).join(' ')
    const id = escapeHtml(s.id)
    const statusCls = s.status === 'ready' ? 'completed' : s.status === 'error' ? 'failed' : 'pending'
    card.innerHTML = `
      <div class="src-head">
        <div>
          <b>${escapeHtml(s.name)}</b>
          <span class="badge">v${escapeHtml(s.version || '?')}</span>
          <span class="st ${statusCls}">${escapeHtml(s.status)}</span>
          ${s.enabled ? '' : '<span class="st canceled">已禁用</span>'}
          <span class="hint" title="音源标识">${id}</span>
        </div>
        <div class="src-act">
          <label class="switch"><input type="checkbox" data-toggle="${id}" ${s.enabled ? 'checked' : ''}/> 启用</label>
          <button data-reload="${id}">重载</button>
          <button data-del="${id}">删除</button>
        </div>
      </div>
      ${s.description ? `<div class="src-desc">${escapeHtml(s.description)}${s.author ? ' · ' + escapeHtml(s.author) : ''}</div>` : ''}
      ${s.errorMessage ? `<div class="src-err">错误: ${escapeHtml(s.errorMessage)}</div>` : ''}
      <div class="src-plats">${platforms}</div>`
    container.appendChild(card)
  }
  container.querySelectorAll('[data-toggle]').forEach((cb) => cb.addEventListener('change', async () => {
    try { await fetchJSON(`/api/v1/sources/${cb.dataset.toggle}/enabled`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: cb.checked }) }); toast(cb.checked ? '已启用' : '已禁用') }
    catch (err) { toast(err.message); cb.checked = !cb.checked }
  }))
  container.querySelectorAll('[data-reload]').forEach((b) => b.addEventListener('click', () => act(`/api/v1/sources/${b.dataset.reload}/reload`, 'POST', '已重载', loadSources)))
  container.querySelectorAll('[data-del]').forEach((b) => b.addEventListener('click', () => { if (confirm('确认删除该音源?')) act(`/api/v1/sources/${b.dataset.del}`, 'DELETE', '已删除', loadSources) }))
}

// ---------- 常规设置（设置子页 general）----------
async function loadSettingsOriginal() {
  try {
    const s = await fetchJSON('/api/v1/settings?pathFormat=absolute')
    if (currentSection === 'settings' && ['download', 'scrape'].includes(currentSub)) renderSettings(s)
  } catch (err) {
    if (currentSection === 'settings' && ['download', 'scrape'].includes(currentSub)) $('#settings-general').innerHTML = `<div class="empty">加载失败: ${escapeHtml(err.message)}</div>`
  }
}

function renderSettings(s) {
  const d = s.download
  const sc2 = s.scrape || { enabled: false, autoOnDownload: false, targetDir: '' }
  const musicRoot = s.musicRoot || s.dataRoot || '/app/music'
  const separator = musicRoot.includes('\\') ? '\\' : '/'
  const directoryExample = (...parts) => [musicRoot.replace(/[\\/]+$/, ''), ...parts].join(separator)
  const safeRoot = escapeHtml(musicRoot)
  const qOpt = (v) => ['flac24bit', 'flac', '320k', '128k'].map((q) => `<option value="${q}" ${q === v ? 'selected' : ''}>${q}</option>`).join('')
  $('#settings-general').innerHTML = `
    <div class="set-card" data-settings-for="download">
      <h3>下载设置</h3>
      <div class="set-row set-download-dir-row"><label for="set-download-dir">下载目录</label><div class="set-download-path"><input id="set-download-dir" type="text" placeholder="${escapeHtml(directoryExample('downloads'))}" value="${escapeHtml(d.dir || '')}" aria-describedby="set-download-dir-hint"><span class="hint" id="set-download-dir-hint">音乐目录下的完整路径，留空停用下载。</span></div></div>
      <div class="set-row"><label>并发数 (1-10)</label><input type="number" id="set-conc" min="1" max="10" value="${d.concurrency}" /></div>
      <div class="set-row"><label>默认音质</label><select id="set-quality">${qOpt(d.defaultQuality)}</select></div>
      <div class="set-row"><label>命名模板</label><input type="text" id="set-tpl" value="${escapeHtml(d.nameTemplate)}" /></div>
      <div class="set-row"><label>封面尺寸 (100-1000)</label><input type="number" id="set-cover" min="100" max="1000" value="${d.coverSize}" /></div>
      <div class="set-row"><label>嵌入封面</label><input type="checkbox" id="set-embed-cover" ${d.embedCover ? 'checked' : ''} /></div>
      <div class="set-row"><label>嵌入歌词</label><input type="checkbox" id="set-embed-lyric" ${d.embedLyric ? 'checked' : ''} /></div>
    </div>

    <div class="set-card" data-settings-for="download">
      <h3>下载后刮削设置</h3>
      <div class="set-row"><label>启用刮削</label><input type="checkbox" id="set-scrape-en" ${sc2.enabled ? 'checked' : ''} /><span class="hint">关闭后下载完成不自动整理入库</span></div>
      <div class="set-row"><label>下载后自动刮削</label><input type="checkbox" id="set-scrape-auto" ${sc2.autoOnDownload ? 'checked' : ''} /></div>
      <div id="set-target-rows" class="media-directory-list"></div>
      <button type="button" class="back-btn" id="set-add-target">＋ 添加整理目录</button>
      <p class="hint media-directory-hint">填写 ${safeRoot} 下的完整路径。可设默认项，下载时也可另选；没有配置目录就只下载。</p>
    </div>

    <div class="set-card" data-settings-for="scrape">
      <h3>曲库歌曲刮削</h3>
      <p class="hint">按下方映射定位曲库歌曲的本地文件。保存刮削结果时会写回原文件，不移动歌曲，也不使用下载后的整理目录。</p>
      <div id="set-mapping-rows" class="media-directory-list"></div>
      <button type="button" class="back-btn" id="set-add-mapping">＋ 添加目录映射</button>
      <p class="hint media-directory-hint">左边填 Navidrome 实际返回的路径前缀（相对路径的根可填 .），右边填 ${safeRoot} 下的完整路径。多条匹配时，以最具体的前缀为准。</p>
    </div>

    <div class="set-actions">
      <button id="set-save">保存设置</button>
    </div>`

  initDirectoryEditors(sc2, directoryExample)
  $$('#settings-general [data-settings-for]').forEach(card => { card.hidden = card.dataset.settingsFor !== currentSub })
  $('#set-save').addEventListener('click', saveSettings)
}

function initDirectoryEditors(scrape, directoryExample) {
  const targets = $('#set-target-rows'), mappings = $('#set-mapping-rows')
  const input = (placeholder, label, value) => {
    const el = document.createElement('input')
    el.type = 'text'; el.placeholder = placeholder; el.setAttribute('aria-label', label); el.value = value || ''
    return el
  }
  const remove = row => {
    const el = document.createElement('button')
    el.type = 'button'; el.className = 'back-btn'; el.textContent = '移除'; el.onclick = () => {
      row.remove()
      if (!targets.querySelector(':checked')) targets.querySelector('input[type=radio]')?.click()
    }
    return el
  }
  const addTarget = ({ id, name, dir } = {}, isDefault = false) => {
    const row = document.createElement('div')
    row.className = 'media-directory-row media-target-row'
    row.dataset.id = id || `target-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
    const choice = document.createElement('input'); choice.type = 'radio'; choice.name = 'scrape-target-default'
    const label = document.createElement('label'); label.append(choice, '默认')
    row.append(input('例如：华语曲库', '整理目录名称', name), input(directoryExample('scraped', 'chinese'), '整理目录完整路径', dir), label, remove(row))
    targets.append(row)
    if (isDefault || targets.children.length === 1) choice.checked = true
    if (!id) row.querySelector('input')?.focus()
  }
  const addMapping = ({ remoteDir, localDir } = {}, focus = false) => {
    const row = document.createElement('div'); row.className = 'media-directory-row'
    row.append(input('/music 或 .', 'Navidrome 路径前缀', remoteDir), input(directoryExample('music'), 'MusicHub 本地完整路径', localDir), remove(row))
    mappings.append(row)
    if (focus) row.querySelector('input')?.focus()
  }
  const configured = scrape.targetDirs?.length ? scrape.targetDirs : (scrape.targetDir ? [{ id: 'legacy-default', name: '默认目录', dir: scrape.targetDir }] : [])
  configured.forEach(row => addTarget(row, row.id === scrape.defaultTargetId))
  const existing = scrape.libraryMappings || (scrape.libraryRemoteDir && scrape.libraryLocalDir ? [{ remoteDir: scrape.libraryRemoteDir, localDir: scrape.libraryLocalDir }] : [])
  existing.forEach(row => addMapping(row))
  $('#set-add-target').onclick = () => addTarget()
  $('#set-add-mapping').onclick = () => addMapping({}, true)
}
function readScrapeTargets() {
  const rows = $$('#set-target-rows > div')
  const targetDirs = rows.map(row => {
    const [name, dir] = [...row.querySelectorAll('input[type=text]')].map(el => el.value.trim())
    if (!name || !dir) throw Error('请填写整理目录的名称和完整路径，或者移除空白行。')
    return { id: row.dataset.id, name, dir }
  })
  return { targetDir: '', targetDirs, defaultTargetId: rows.find(row => row.querySelector(':checked'))?.dataset.id || '' }
}
function readLibraryMappings() {
  return $$('#set-mapping-rows > div').map(row => {
    const [remoteDir, localDir] = [...row.querySelectorAll('input')].map(el => el.value.trim())
    if (!remoteDir || !localDir) throw Error('请填写每条映射的两侧目录，或者移除空白行。')
    return { remoteDir, localDir }
  })
}

// ---------- 曲库连接 ----------
let connectionLoad = 0
const connectionEndpoint = '/api/v1/library/settings'
function renderLibraryConnection(s) {
  $('#library-url').value = s.url || ''
  $('#library-user').value = s.user || ''
  $('#library-password').value = ''
  $('#library-password').placeholder = s.passwordSet ? '已设置，留空保持不变' : '输入 Navidrome 密码'
}
function lockLibraryConnection(busy) {
  $('#library-connection-form').querySelectorAll('button,input').forEach(el => { el.disabled = busy })
}
async function loadLibraryConnection() {
  const load = ++connectionLoad
  const status = $('#library-connection-status')
  status.textContent = '正在读取配置…'
  lockLibraryConnection(true)
  try {
    const s = await fetchJSON(connectionEndpoint)
    if (load !== connectionLoad) return
    renderLibraryConnection(s)
    status.textContent = '保存前会验证连接，密码不会回显。'
  } catch (err) { if (load === connectionLoad) status.textContent = `读取失败：${err.message}` }
  finally { if (load === connectionLoad) lockLibraryConnection(false) }
}
async function submitLibraryConnection(testOnly) {
  const form = $('#library-connection-form')
  if (!form.reportValidity()) return
  const load = ++connectionLoad
  const status = $('#library-connection-status')
  const body = { url: $('#library-url').value.trim(), user: $('#library-user').value.trim(), password: $('#library-password').value }
  lockLibraryConnection(true)
  status.textContent = testOnly ? '正在测试连接…' : '正在验证并保存…'
  try {
    const s = await fetchJSON(connectionEndpoint + (testOnly ? '/test' : ''), {
      method: testOnly ? 'POST' : 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    })
    if (!testOnly) { libPlCache = null; void checkLibraryStatus() }
    if (load !== connectionLoad) return
    if (!testOnly) renderLibraryConnection(s)
    status.textContent = testOnly ? '连接成功。尚未保存。' : '连接已保存，曲库将在后台更新。'
  } catch (err) { if (load === connectionLoad) status.textContent = `操作失败：${err.message}` }
  finally { if (load === connectionLoad) lockLibraryConnection(false) }
}
$('#library-connection-form').onsubmit = e => { e.preventDefault(); void submitLibraryConnection(false) }
$('#library-connection-test').onclick = () => void submitLibraryConnection(true)

// ---------- API 控制台 ----------
let apiKeyRequest = 0
function clearApiKeyPanel() {
  ++apiKeyRequest
  $('#apikey-reveal-row').hidden = true
  $('#apikey-value').textContent = ''
  $('#apikey-copy-current').hidden = true
  $('#apikey-copy-current').disabled = false
}
const speakerToggle = $('#speaker-key-toggle')
function renderSpeakerPermission(configured, enabled) {
  speakerToggle.disabled = !configured || typeof enabled !== 'boolean'
  speakerToggle.dataset.enabled = String(enabled === true)
  speakerToggle.textContent = enabled ? '关闭权限' : '开启权限'
  $('#speaker-key-status').textContent = !configured ? '请先生成 APPKEY' : speakerToggle.disabled ? '请更新 MusicHub 服务端' : enabled ? '已开启' : '未开启'
}
speakerToggle.onclick = async () => {
  const speakerEnabled = speakerToggle.dataset.enabled !== 'true'
  if (speakerEnabled && !confirm('允许所有持有当前 APPKEY 的客户端控制音箱、修改语音接管并查看家庭对话和播放记录？')) return
  const request = apiKeyRequest
  speakerToggle.disabled = $('#apikey-gen').disabled = $('#apikey-revoke').disabled = true
  try {
    const result = await fetchJSON('/api/v1/settings/apikey/speaker', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-MusicHub-Speaker': '1' },
      body: JSON.stringify({ speakerEnabled }),
    })
    if (request !== apiKeyRequest) return
    if (result.speakerEnabled !== speakerEnabled) throw new Error('请刷新后核对授权状态')
    renderSpeakerPermission(true, result.speakerEnabled)
  } catch (err) {
    if (request === apiKeyRequest) $('#speaker-key-status').textContent = `未确认权限状态，请刷新：${err.message}`
  } finally {
    if (request === apiKeyRequest) $('#apikey-gen').disabled = $('#apikey-revoke').disabled = false
  }
}
function renderApiKeyStatus(configured, speakerEnabled) {
  renderSpeakerPermission(configured, speakerEnabled)
  $('#apikey-status').textContent = configured ? '已设置' : '未设置'
  $('#apikey-copy-current').hidden = !configured
  $('#apikey-copy-current').disabled = false
  $('#apikey-gen').textContent = configured ? '重新生成' : '生成 APPKEY'
  $('#apikey-gen').disabled = false
  $('#apikey-revoke').hidden = !configured
  $('#apikey-revoke').disabled = false
}
async function loadApiKeyPanel() {
  clearApiKeyPanel()
  const request = apiKeyRequest
  $('#apikey-status').textContent = '加载中…'
  $('#speaker-key-status').textContent = '加载中…'
  speakerToggle.disabled = true
  $('#apikey-gen').disabled = true
  $('#apikey-revoke').hidden = true
  try {
    const s = await fetchJSON('/api/v1/settings')
    if (request === apiKeyRequest) renderApiKeyStatus(s.auth?.apiKeySet, s.auth?.speakerEnabled)
  } catch (err) { if (request === apiKeyRequest) $('#speaker-key-status').textContent = $('#apikey-status').textContent = `加载失败：${err.message}` }
}
$('#apikey-gen').onclick = async () => {
  if (!confirm('生成新 Key 会使旧 Key 立即失效并关闭小爱音箱权限，明文只显示这一次。继续吗？')) return
  const request = apiKeyRequest
  const gen = $('#apikey-gen'), revoke = $('#apikey-revoke')
  speakerToggle.disabled = gen.disabled = revoke.disabled = true
  try {
    const r = await fetchJSON('/api/v1/settings/apikey/generate', { method: 'POST' })
    if (request !== apiKeyRequest) return
    renderApiKeyStatus(true, r.speakerEnabled)
    $('#apikey-value').textContent = r.apiKey
    $('#apikey-reveal-row').hidden = false
    toast('已生成，请立即复制保存')
  } catch (err) { if (request === apiKeyRequest) { toast(`生成失败：${err.message}`); loadApiKeyPanel() } }
  finally { if (request === apiKeyRequest) gen.disabled = revoke.disabled = false }
}
$('#apikey-revoke').onclick = async () => {
  if (!confirm('撤销后，使用该 Key 的程序将立即失效。继续吗？')) return
  const request = apiKeyRequest
  const gen = $('#apikey-gen'), revoke = $('#apikey-revoke')
  speakerToggle.disabled = gen.disabled = revoke.disabled = true
  try {
    await fetchJSON('/api/v1/settings/apikey', { method: 'DELETE' })
    if (request !== apiKeyRequest) return
    clearApiKeyPanel()
    renderApiKeyStatus(false)
    toast('已撤销')
  } catch (err) { if (request === apiKeyRequest) { toast(`撤销失败：${err.message}`); loadApiKeyPanel() } }
  finally { if (request === apiKeyRequest) gen.disabled = revoke.disabled = false }
}
async function copyApiKey(value) {
  let copied = false
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value)
      copied = true
    }
  } catch {}
  if (!copied) {
    const field = document.createElement('textarea')
    try {
      field.value = value
      field.readOnly = true
      field.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0'
      document.body.append(field)
      field.select()
      copied = document.execCommand('copy') === true
    } catch {} finally { field.remove() }
  }
  toast(copied ? '已复制' : '无法自动复制，请手动选择密钥复制')
  return copied
}
$('#apikey-copy-current').onclick = async () => {
  const button = $('#apikey-copy-current')
  if (button.disabled) return
  button.disabled = true
  try {
    const r = await fetchJSON('/api/v1/settings/apikey')
    if (typeof r.apiKey !== 'string' || !r.apiKey) throw new Error('尚未生成 APPKEY')
    if (!(await copyApiKey(r.apiKey))) {
      $('#apikey-value').textContent = r.apiKey
      $('#apikey-reveal-row').hidden = false
    }
  } catch (err) { toast(`复制失败：${err.message}`) }
  finally { button.disabled = false }
}
$('#apikey-copy').onclick = async () => {
  const value = $('#apikey-value').textContent
  if (!value) return
  await copyApiKey(value)
}
function renderApiTable(box, headings, rows, codeColumn) {
  const table = document.createElement('table')
  const header = table.createTHead().insertRow()
  for (const text of headings) {
    const th = document.createElement('th'); th.scope = 'col'; th.textContent = text; header.append(th)
  }
  const body = table.createTBody()
  for (const cells of rows) {
    const row = body.insertRow()
    cells.forEach((value, i) => {
      const cell = row.insertCell()
      if (i !== codeColumn) cell.textContent = value
      else { const code = document.createElement('code'); code.textContent = value; cell.append(code) }
    })
  }
  box.replaceChildren(table)
}
async function loadApiList() {
  const box = $('#api-list')
  box.textContent = '加载中…'
  try {
    const data = await fetchJSON('/api/v1/api-console/endpoints')
    renderApiTable(box, ['方法', '路径', '类别', '用途'], data.endpoints.map(e => [e.method, e.path, e.group, e.description]), 1)
  } catch (err) { box.textContent = `加载失败：${err.message}` }
}
async function loadApiCalls() {
  const box = $('#api-calls'), refresh = $('#api-calls-refresh')
  if (refresh.disabled) return
  refresh.disabled = true
  box.textContent = '加载中…'
  try {
    const data = await fetchJSON('/api/v1/api-console/calls')
    if (!data.records.length) { box.textContent = '暂无 APPKEY 调用记录'; return }
    renderApiTable(box, ['时间', '方法', '接口', '状态码', '耗时'], data.records.map(r => [new Date(r.time).toLocaleString('zh-CN', {hour12:false}), r.method, r.path, r.status, `${r.durationMs} ms`]), 2)
  } catch (err) { box.textContent = `加载失败：${err.message}` }
  finally { refresh.disabled = false }
}
$('#api-calls-refresh').onclick = loadApiCalls

async function saveSettings() {
  const patch = {
    download: {
      dir: $('#set-download-dir').value.trim(),
      concurrency: parseInt($('#set-conc').value),
      defaultQuality: $('#set-quality').value,
      nameTemplate: $('#set-tpl').value,
      coverSize: parseInt($('#set-cover').value),
      embedCover: $('#set-embed-cover').checked,
      embedLyric: $('#set-embed-lyric').checked,
    },
    scrape: {
      enabled: $('#set-scrape-en').checked,
      autoOnDownload: $('#set-scrape-auto').checked,
    },
  }
  try {
    if (currentSub !== 'download') delete patch.download
    if (currentSub === 'scrape') patch.scrape = { libraryMappings: readLibraryMappings() }
    else if (currentSub === 'download') Object.assign(patch.scrape, readScrapeTargets())
    else delete patch.scrape
    await fetchJSON('/api/v1/settings', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch) })
    toast('已保存')
    if (currentSection === 'settings' && !$('#settings-general').hidden) loadSettingsOriginal()
  } catch (err) { toast(`保存失败: ${err.message}`) }
}

// ---------- 网络电台 (radio5.cn) ----------
let netRadioCatalog = null
let netRadioActivePath = 'fm/cmg'

async function loadNetRadio() {
  // 切回分类首页
  $('#net-radio-home').hidden = false
  $('#net-radio-search-page').hidden = true
  // 加载分类目录填充筛选下拉
  if (!netRadioCatalog) {
    try {
      netRadioCatalog = await fetchJSON('/api/v1/radio5/categories')
      fillFilterSelects(netRadioCatalog)
    } catch { /* 目录静态，失败也继续 */ }
  }
  // 默认加载第一个快捷标签（央媒）
  const activeTab = $('#net-radio-quick-tabs .ptab.active[data-path]') || $('#net-radio-quick-tabs .ptab[data-path]')
  if (activeTab) {
    netRadioActivePath = activeTab.dataset.path
    await loadNetRadioStations(netRadioActivePath)
  }
}

function fillFilterSelects(cat) {
  const fill = (sel, opts) => {
    const el = $(sel)
    if (!el) return
    opts.forEach((o) => { const opt = document.createElement('option'); opt.value = o.path; opt.textContent = o.label; el.appendChild(opt) })
  }
  fill('#filter-level', cat.level)
  fill('#filter-area', cat.area)
  fill('#filter-type', cat.type)
  fill('#filter-language', cat.language)
}

async function loadNetRadioStations(path) {
  netRadioActivePath = path
  $('#net-radio-home').hidden = false
  $('#net-radio-search-page').hidden = true
  const grid = $('#net-radio-grid')
  const status = $('#net-radio-status')
  status.textContent = '加载中…'
  grid.innerHTML = ''
  try {
    const d = await fetchJSON(`/api/v1/radio5/stations?cat=${encodeURIComponent(path)}`)
    status.textContent = `共 ${d.total} 个电台`
    renderNetRadioGrid(grid, d.stations)
  } catch (err) {
    status.textContent = ''
    grid.innerHTML = `<div class="empty">加载失败：${escapeHtml(err.message)}</div>`
  }
}

function renderNetRadioGrid(grid, stations) {
  if (!stations.length) { grid.innerHTML = '<div class="empty">暂无电台</div>'; return }
  grid.innerHTML = stations.map((s) => `
    <div class="radio-card" data-slug="${escapeHtml(s.slug)}" data-name="${escapeHtml(s.name)}" data-cover="${escapeHtml(s.cover || '')}">
      <div class="radio-cover-wrap">${coverHtml(s.cover, s.name)}</div>
      <div class="radio-info">
        <div class="radio-name">${escapeHtml(s.name)}</div>
        <div class="radio-artist">${escapeHtml(s.artist || '网络电台')}</div>
      </div>
      <div class="radio-card-act">
        <button class="radio-play-btn" data-slug="${escapeHtml(s.slug)}">▶ 播放</button>
        <button class="radio-add-btn" data-slug="${escapeHtml(s.slug)}" title="添加到 Navidrome 本地电台">＋ 本地</button>
      </div>
    </div>`).join('')
  grid.querySelectorAll('.radio-card').forEach((card) => {
    // 点卡片区域（非按钮）播放
    card.addEventListener('click', (e) => {
      if (e.target.closest('button')) return
      playRadioStream(card.dataset.slug, card)
    })
    card.querySelector('.radio-play-btn')?.addEventListener('click', (e) => {
      e.stopPropagation()
      playRadioStream(card.dataset.slug, card)
    })
    card.querySelector('.radio-add-btn')?.addEventListener('click', (e) => {
      e.stopPropagation()
      addRadioToLocal(card.dataset.slug, card.dataset.name, card)
    })
  })
}

// 添加网络电台到 Navidrome 本地电台：现取流地址 + 详情页 URL，调创建接口
// 注：Subsonic createInternetRadioStation 不支持封面图，电台图片无法通过 API 创建
async function addRadioToLocal(slug, name, cardEl) {
  const btn = cardEl?.querySelector('.radio-add-btn')
  if (btn) { btn.disabled = true; btn.textContent = '添加中…' }
  try {
    // 取流地址（时效 key，服务端现取）
    const stream = await fetchJSON(`/api/v1/radio5/stream/${encodeURIComponent(slug)}`)
    const detailUrl = `https://radio5.cn/play/radio/${encodeURIComponent(slug)}`
    await fetchJSON('/api/v1/navidrome/radio', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ streamUrl: stream.streamUrl, name: name || stream.title, homepageUrl: detailUrl }),
    })
    toast(`已添加到本地电台：${name}`)
    if (btn) { btn.textContent = '✓ 已添加'; btn.classList.add('added') }
  } catch (err) {
    toast(`添加失败：${err.message}`)
    if (btn) { btn.disabled = false; btn.textContent = '＋ 本地' }
  }
}

// 快捷标签切换
$$('#net-radio-quick-tabs .ptab').forEach((t) => {
  t.addEventListener('click', () => {
    if (t.dataset.advanced) {
      // 高级筛选折叠切换
      $('#net-radio-filter').hidden = !$('#net-radio-filter').hidden
      return
    }
    $$('#net-radio-quick-tabs .ptab').forEach((x) => x.classList.toggle('active', x === t))
    loadNetRadioStations(t.dataset.path)
  })
})

// 高级筛选应用：四维任选，应用后取消快捷标签激活
$('#filter-apply')?.addEventListener('click', () => {
  const path = $('#filter-level').value || $('#filter-area').value || $('#filter-type').value || $('#filter-language').value
  if (!path) { toast('请至少选择一个筛选维度'); return }
  $$('#net-radio-quick-tabs .ptab').forEach((x) => x.classList.remove('active'))
  loadNetRadioStations(path)
})
$('#filter-reset')?.addEventListener('click', () => {
  ;['#filter-level', '#filter-area', '#filter-type', '#filter-language'].forEach((s) => { $(s).value = '' })
})

// 刷新
$('#net-radio-refresh')?.addEventListener('click', () => loadNetRadioStations(netRadioActivePath))

// 搜索
$('#net-radio-search-btn')?.addEventListener('click', () => {
  const q = $('#net-radio-keyword').value.trim()
  if (!q) return
  searchNetRadio(q)
})
$('#net-radio-keyword')?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { const q = $('#net-radio-keyword').value.trim(); if (q) searchNetRadio(q) }
})
$('#net-radio-back')?.addEventListener('click', () => loadNetRadioStations(netRadioActivePath))

async function searchNetRadio(q) {
  $('#net-radio-home').hidden = true
  $('#net-radio-search-page').hidden = false
  const grid = $('#net-radio-search-grid')
  const status = $('#net-radio-search-status')
  status.textContent = '搜索中…'
  grid.innerHTML = ''
  try {
    const d = await fetchJSON(`/api/v1/radio5/search?q=${encodeURIComponent(q)}`)
    status.textContent = `找到 ${d.total} 个电台`
    renderNetRadioGrid(grid, d.stations)
  } catch (err) {
    status.textContent = ''
    grid.innerHTML = `<div class="empty">搜索失败：${escapeHtml(err.message)}</div>`
  }
}

// 点电台卡片 → 取流 → 播放（HLS）
async function playRadioStream(slug, cardEl) {
  document.querySelectorAll('.radio-card.playing').forEach((c) => c.classList.remove('playing'))
  if (cardEl) cardEl.classList.add('playing')
  let stream
  try {
    stream = await fetchJSON(`/api/v1/radio5/stream/${encodeURIComponent(slug)}`)
  } catch (err) {
    toast(`取流失败：${err.message}`)
    return
  }
  // 单元素队列播放，radio 类型走 HLS 分支
  startQueue([{
    kind: 'radio',
    slug,
    streamUrl: stream.streamUrl,
    label: stream.title || '网络电台',
    cover: stream.cover || '',
    artist: stream.artist || '',
    isHls: true,
  }], { cover: stream.cover || '', name: stream.title || '网络电台' })
}

// ---------- 本地电台 (Navidrome) ----------
async function loadLocalRadio() {
  const list = $('#local-radio-list')
  const status = $('#local-radio-status')
  const summary = $('#local-radio-summary')
  status.textContent = '加载中…'
  list.innerHTML = ''
  summary.textContent = ''
  try {
    const d = await fetchJSON('/api/v1/navidrome/radio')
    status.textContent = ''
    summary.textContent = `共 ${d.total} 个电台`
    renderLocalRadioList(list, d.stations)
  } catch (err) {
    status.textContent = ''
    summary.textContent = ''
    list.innerHTML = `<div class="empty">${escapeHtml(err.message)}。请在 Navidrome 后台 Settings > Radio 添加电台。</div>`
  }
}

function renderLocalRadioList(listEl, stations) {
  if (!stations.length) { listEl.innerHTML = '<div class="empty">未配置电台。请到 Navidrome 后台 > Settings > Radio 添加。</div>'; return }
  listEl.className = 'pl-grid'
  listEl.innerHTML = stations.map((s) => {
    // 有 coverArt 走封面代理，无则占位图 📻
    const cover = s.coverArt
      ? `<img class="song-card-cover" src="/api/v1/navidrome/cover/${encodeURIComponent(s.coverArt)}" loading="lazy" onerror="this.style.display='none';this.nextElementSibling.style.display='flex'"><span class="song-card-icon" style="display:none">📻</span>`
      : `<span class="song-card-icon">📻</span>`
    // 首页URL可点击（有则显示，stopPropagation 避免触发卡片播放）
    const home = s.homepageUrl
      ? `<a class="radio-home-url" href="${escapeHtml(s.homepageUrl)}" target="_blank" rel="noopener" title="电台首页">${escapeHtml(s.homepageUrl)}</a>`
      : '<span class="radio-home-url none">无首页</span>'
    return `
    <div class="radio-card local-radio-card" data-url="${escapeHtml(s.streamUrl)}" data-name="${escapeHtml(s.name)}">
      <div class="radio-cover-wrap">${cover}</div>
      <div class="radio-info">
        <div class="radio-name">${escapeHtml(s.name)}</div>
        <div class="radio-stream" title="${escapeHtml(s.streamUrl)}">推流：${escapeHtml(s.streamUrl)}</div>
        ${home}
      </div>
      <div class="radio-card-act">
        <button class="radio-play-btn">▶ 播放</button>
      </div>
    </div>` }).join('')
  listEl.querySelectorAll('.local-radio-card').forEach((card) => {
    // 点卡片区域（非按钮/链接）播放
    card.addEventListener('click', (e) => {
      if (e.target.closest('button, a')) return
      playLocalRadio(card.dataset.url, card.dataset.name, card)
    })
    card.querySelector('.radio-play-btn')?.addEventListener('click', (e) => {
      e.stopPropagation()
      playLocalRadio(card.dataset.url, card.dataset.name, card)
    })
    // 首页链接点击不触发播放
    card.querySelector('.radio-home-url')?.addEventListener('click', (e) => e.stopPropagation())
  })
}

function playLocalRadio(url, name, cardEl) {
  document.querySelectorAll('.local-radio-card.playing').forEach((r) => r.classList.remove('playing'))
  if (cardEl) cardEl.classList.add('playing')
  // mp3 直链，原生 audio 播放，radio 类型非 HLS 分支
  startQueue([{
    kind: 'radio',
    streamUrl: url,
    label: name,
    cover: '',
    artist: '',
    isHls: false,
  }], { cover: '', name })
}

$('#local-radio-refresh')?.addEventListener('click', loadLocalRadio)

// ---------- 鉴权（登出按钮 + 401 跳登录） ----------
async function initAuth() {
  try {
    const r = await fetchJSON('/api/v1/auth/status')
    if (r.enabled) {
      const btn = $('#logout-btn')
      btn.hidden = false
      btn.addEventListener('click', async (e) => {
        e.preventDefault()
        try { await fetchJSON('/api/v1/auth/logout', { method: 'POST' }) } catch { /* ignore */ }
        location.href = '/login.html'
      })
    }
    // 启动全局下载任务轮询（悬浮球角标）
    startGlobalTasksPolling()
    // 侧栏：曲库状态 + 个人中心
    initProfileMenu()
    // 串行轮询，避免慢连接时请求堆积；同步时 3 秒更新一次。
    const pollLibraryStatus = async () => {
      const loading = await checkLibraryStatus()
      setTimeout(pollLibraryStatus, loading ? 3000 : 15000)
    }
    pollLibraryStatus()
  } catch { /* ignore */ }
}
initAuth()

// ---------- 工具 ----------
async function fetchJSON(url, opts) {
  const resp = await fetch(url, opts)
  if (resp.status === 401) { location.href = '/login.html' + location.hash; throw new Error('未授权') }
  const data = await resp.json().catch(() => ({}))
  if (!resp.ok) throw new Error(data?.error || `HTTP ${resp.status}`, { cause: data })
  return data
}

function escapeHtml(str) {
  return String(str ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
}

// ---------- 曲库 ----------
// ---------- 曲库统计（独立曲库菜单）----------
let libStatsCache = null
async function loadLibraryStats(force = false) {
  const el = $('#library-stats')
  const sum = $('#lib-stats-summary')
  if (!el) return
  // 有缓存直接渲染，跳过实时 Navidrome /stats 往返，避免切换卡顿；force=true 强制重拉
  if (!force && libStatsCache) { renderLibraryStats(libStatsCache); return }
  el.innerHTML = '<div class="empty">加载中…</div>'
  try {
    const d = await fetchJSON('/api/v1/navidrome/stats')
    libStatsCache = d
    renderLibraryStats(d)
  } catch (err) {
    el.innerHTML = `<div class="empty">加载失败：${escapeHtml(err.message)}</div>`
  }
}
function renderLibraryStats(d) {
  const el = $('#library-stats')
  const sum = $('#lib-stats-summary')
  if (!el || !d) return
  sum.textContent = `${d.songCount} 首 · ${d.artistCount} 位艺术家 · ${d.albumCount} 张专辑`
  const pls = d.playlists || []
  el.innerHTML = `
    <div style="display:flex;gap:12px;flex-wrap:wrap;margin-bottom:16px">
      <div class="src-card" style="flex:1;min-width:120px;text-align:center"><div style="font-size:24px;font-weight:600;color:var(--accent)">${d.songCount}</div><div style="font-size:13px;color:var(--text-muted)">歌曲</div></div>
      <div class="src-card" style="flex:1;min-width:120px;text-align:center"><div style="font-size:24px;font-weight:600;color:var(--accent)">${d.artistCount}</div><div style="font-size:13px;color:var(--text-muted)">艺术家</div></div>
      <div class="src-card" style="flex:1;min-width:120px;text-align:center"><div style="font-size:24px;font-weight:600;color:var(--accent)">${d.albumCount}</div><div style="font-size:13px;color:var(--text-muted)">专辑</div></div>
      <div class="src-card" style="flex:1;min-width:120px;text-align:center"><div style="font-size:24px;font-weight:600;color:var(--accent)">${pls.length}</div><div style="font-size:13px;color:var(--text-muted)">歌单</div></div>
    </div>
    <h3 class="platform-group" style="border-left:3px solid var(--accent);padding-left:6px;font-size:14px;color:#555;margin:12px 0 8px">🎵 Navidrome 歌单</h3>
    <div id="lib-stats-pl-grid" class="pl-grid"></div>`
  const grid = $('#lib-stats-pl-grid')
  if (!pls.length) { grid.innerHTML = `<div class="empty">${term ? '没有匹配的歌单' : '暂无歌单'}</div>`; return }
  grid.innerHTML = pls.map((p) => playlistCardHtml({
    id: p.id, name: p.name,
    cover: p.coverArt ? `/api/v1/navidrome/cover/${encodeURIComponent(p.coverArt)}` : '',
    count: p.songCount, desc: `${p.owner || ''}${p.public ? ' · 公开' : ''}`,
    playKind: 'nav', hideCount: true,
  })).join('')
  // 概览页歌单：卡片整体点击 → 切到曲库歌单页并打开详情；播放按钮 → 整单播放
  bindPlaylistCards('#lib-stats-pl-grid', async (card) => {
    const id = card.dataset.id, name = card.dataset.name
    const cover = card.querySelector('.pl-cover img')?.src || ''
    toast(`加载《${name}》歌曲列表…`)
    try {
      const d2 = await fetchJSON(`/api/v1/navidrome/playlist/${encodeURIComponent(id)}`)
      playLibPlaylist({ name, cover }, d2.songs)
    } catch (err) { toast(`播放失败：${err.message}`) }
  })
  // 卡片整体点击 → 切到曲库歌单页 + 打开详情（播放按钮已 stopPropagation 不触发）
  $$('#lib-stats-pl-grid .pl-card').forEach((card) => {
    card.style.cursor = 'pointer'
    card.addEventListener('click', () => goLibPlaylistDetail(card.dataset.id, card.dataset.name))
  })
}
// 从曲库概览跳到曲库歌单页并打开某歌单详情
function goLibPlaylistDetail(id, name) {
  // 切到 lib-playlists 视图（同菜单点击逻辑）
  openLibraryView('lib-playlists')
  openLibPlaylistDetail(id, name)
}
$('#lib-stats-refresh').addEventListener('click', () => loadLibraryStats(true))

// ---------- 曲库歌曲（Navidrome 库内歌曲列表 + 可播放）----------
let libSongsCache = []
let libStarredIds = new Set() // 已收藏歌曲 id 集合
let libSongsPage = 1
let libSongsTotalPages = 1
let libSongsTotal = 0
let libSongsKeyword = ''
let libSongsFilterTimer = null
async function loadLibSongs(force = false) {
  const list = $('#lib-songs-list')
  const status = $('#lib-songs-status')
  if (!list) return
  // force=true 回到第 1 页（刷新/重进场景）
  if (force) libSongsPage = 1
  status.innerHTML = '<div class="status">加载中…</div>'
  list.innerHTML = ''
  try {
    // 并行取当前页歌曲 + 收藏 id 集合（starred 全量，每页比对收藏状态）
    const qs = new URLSearchParams({ page: String(libSongsPage), pageSize: '18' })
    if (libraryGroup) qs.set(libraryGroup.kind, libraryGroup.name)
    if (currentSub === 'starred') qs.set('starred','1')
    if (libSongsKeyword) qs.set('keyword', libSongsKeyword)
    const [d, sd] = await Promise.all([
      fetchJSON(`/api/v1/navidrome/songs?${qs.toString()}`),
      fetchJSON('/api/v1/navidrome/starred'),
    ])
    libSongsCache = d.songs || []
    libStarredIds = new Set(sd.ids || [])
    libSongsTotal = d.total
    libSongsTotalPages = d.totalPages
    renderLibSongs(libSongsCache)
    renderLibSongsPager()
  } catch (err) {
    status.innerHTML = `<div class="status err">${escapeHtml(err.message)}</div>`
  }
}
// 翻页：更新页码后重拉当前页
function libSongsGoPage(page) {
  if (page < 1 || page > libSongsTotalPages || page === libSongsPage) return
  libSongsPage = page
  loadLibSongs(false)
}
// 分页器渲染：上一页 · 第X/Y页 · 下一页 + 跳页输入
function renderLibSongsPager() {
  const pager = $('#lib-songs-pager')
  if (!pager) return
  if (libSongsTotalPages <= 1) { pager.hidden = true; return }
  pager.hidden = false
  const prevDisabled = libSongsPage <= 1
  const nextDisabled = libSongsPage >= libSongsTotalPages
  pager.innerHTML = `
    <button class="pager-btn" data-page="${libSongsPage - 1}" ${prevDisabled ? 'disabled' : ''}>上一页</button>
    <span class="pager-info">第 <input type="number" class="pager-input" min="1" max="${libSongsTotalPages}" value="${libSongsPage}"> / ${libSongsTotalPages} 页</span>
    <button class="pager-btn" data-page="${libSongsPage + 1}" ${nextDisabled ? 'disabled' : ''}>下一页</button>`
  pager.querySelectorAll('.pager-btn').forEach((b) => {
    b.addEventListener('click', () => libSongsGoPage(parseInt(b.dataset.page, 10)))
  })
  const input = pager.querySelector('.pager-input')
  if (input) {
    input.addEventListener('change', () => {
      const p = parseInt(input.value, 10)
      if (p >= 1 && p <= libSongsTotalPages) libSongsGoPage(p)
      else input.value = String(libSongsPage)
    })
  }
}
function libSongRowHtml(s, opts = {}) {
  // 大卡片模式：大封面在上 + 信息 + 操作按钮在底
  const cover = coverHtml(s.coverArt ? '/api/v1/navidrome/cover/' + encodeURIComponent(s.coverArt) : '', s.title, 'lib-song-cover', 'lib-song-cover-ph')
  const dur = s.duration ? fmtTime(s.duration) : ''
  const plays = (typeof s.playCount === 'number' && s.playCount > 0) ? `<span class="lib-song-plays" title="播放次数">▶ ${s.playCount}</span>` : ''
  const removeBtn = opts.removable ? `<button class="lib-song-remove" data-id="${escapeHtml(s.id)}" title="移出歌单"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/></svg></button>` : ''
  const starred = libStarredIds.has(s.id)
  const starIcon = starred
    ? '<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><path d="M12 21s-7-4.5-9.5-9C1 9 2.5 5 6 5c2 0 3.5 1 6 3.5C14.5 6 16 5 18 5c3.5 0 5 4 3.5 7-2.5 4.5-9.5 9-9.5 9z"/></svg>'
    : '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20.8 4.6a5.5 5.5 0 0 0-7.8 0L12 5.6l-1-1a5.5 5.5 0 0 0-7.8 7.8l1 1L12 21l7.8-7.6 1-1a5.5 5.5 0 0 0 0-7.8z"/></svg>'
  return `<div class="lib-song-card" data-id="${escapeHtml(s.id)}">
    <div class="lib-song-cover-wrap">${cover}</div>
    <div class="lib-song-info">
      <div class="lib-song-title">${escapeHtml(s.title)}</div>
      <div class="lib-song-artist">${escapeHtml(s.artist)}${s.album ? ' · ' + escapeHtml(s.album) : ''}</div>
      <div class="lib-song-meta">${plays}${dur ? `<span class="lib-song-dur">${dur}</span>` : ''}</div>
    </div>
    <div class="lib-song-act">
      <button type="button" class="lib-song-play" data-id="${escapeHtml(s.id)}" title="播放" aria-label="播放"><svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg></button>
      <button type="button" class="lib-song-queue" data-id="${escapeHtml(s.id)}" title="加入播放队列" aria-label="加入播放队列"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="2"/><path d="M12 8v8M8 12h8"/></svg></button>
      <button type="button" class="lib-song-star ${starred ? 'starred' : ''}" data-id="${escapeHtml(s.id)}" title="${starred ? '取消收藏' : '收藏'}" aria-label="${starred ? '取消收藏' : '收藏'}">${starIcon}</button>
      <button type="button" class="lib-song-info-btn" data-id="${escapeHtml(s.id)}" title="歌曲信息" aria-label="歌曲信息"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 11v6m0-10v1"/></svg></button>
      <button type="button" class="lib-song-scrape-btn" data-id="${escapeHtml(s.id)}" title="歌曲刮削" aria-label="歌曲刮削"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" aria-hidden="true"><path d="m4 20 4.5-1 11-11a2.5 2.5 0 0 0-3.5-3.5l-11 11L4 20Zm9.5-13 3.5 3.5"/></svg></button>
      ${removeBtn}
    </div>
  </div>`
}
function bindLibSongPlay(container, songs) {
  container.querySelectorAll('.lib-song-scrape-btn').forEach(b => b.onclick = () => {
    const song = songs.find(s => s.id === b.dataset.id)
    if (song) window.openLibraryTrackScraper(song)
  })
  container.querySelectorAll('.lib-song-info-btn').forEach(b => b.onclick = () => {
    const song = songs.find(s => s.id === b.dataset.id)
    if (song) window.openLibraryTrackInfo(song)
  })
  container.querySelectorAll('.lib-song-play').forEach((b) => b.addEventListener('click', (e) => {
    e.stopPropagation()
    const song = songs.find((x) => x.id === b.dataset.id)
    if (song) playLibSong(song)
  }))
  // 加入播放队列（追加到 playQueue 末尾，不立即播放）
  container.querySelectorAll('.lib-song-queue').forEach((b) => b.addEventListener('click', async (e) => {
    e.stopPropagation()
    const song = songs.find((x) => x.id === b.dataset.id)
    if (!song) return
    const item = { kind: 'nav', id: song.id, label: `${song.title} - ${song.artist}`, cover: song.coverArt ? `/api/v1/navidrome/cover/${encodeURIComponent(song.coverArt)}` : '' }
    playQueue.push(item)
    // 若队列原本为空，则从这首开始播
    if (playIndex < 0) { playIndex = 0; playCurrent() }
    else { renderQueuePanel(); toast(`已加入队列：${song.title}`) }
  }))
  // 收藏 / 取消收藏
  const STAR_FILL = '<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><path d="M12 21s-7-4.5-9.5-9C1 9 2.5 5 6 5c2 0 3.5 1 6 3.5C14.5 6 16 5 18 5c3.5 0 5 4 3.5 7-2.5 4.5-9.5 9-9.5 9z"/></svg>'
  const STAR_LINE = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20.8 4.6a5.5 5.5 0 0 0-7.8 0L12 5.6l-1-1a5.5 5.5 0 0 0-7.8 7.8l1 1L12 21l7.8-7.6 1-1a5.5 5.5 0 0 0 0-7.8z"/></svg>'
  container.querySelectorAll('.lib-song-star').forEach((b) => b.addEventListener('click', async (e) => {
    e.stopPropagation()
    const id = b.dataset.id
    const wasStarred = libStarredIds.has(id)
    try {
      await fetchJSON(`/api/v1/navidrome/${wasStarred ? 'unstar' : 'star'}/${encodeURIComponent(id)}`, { method: 'POST' })
      if (wasStarred) { libStarredIds.delete(id); b.classList.remove('starred'); b.innerHTML = STAR_LINE; b.title = '收藏'; toast('已取消收藏') }
      else { libStarredIds.add(id); b.classList.add('starred'); b.innerHTML = STAR_FILL; b.title = '取消收藏'; toast('已收藏') }
      b.setAttribute('aria-label', b.title)
    } catch (err) { toast(`操作失败：${err.message}`) }
  }))
}
function renderLibSongs(songs) {
  const list = $('#lib-songs-list')
  const status = $('#lib-songs-status')
  status.innerHTML = ''
  if (!songs.length) { list.innerHTML = '<div class="empty">曲库暂无歌曲</div>'; return }
  list.className = 'pl-grid'
  list.innerHTML = songs.map(libSongRowHtml).join('')
  bindLibSongPlay(list, songs)
}
// playLibSong 已在上方播放队列模块定义（插队头播放逻辑），此处不再重复定义
$('#lib-songs-keyword').addEventListener('change', (event) => rememberLibrarySearch(event.target.value.trim()))
$('#lib-songs-keyword').addEventListener('input', () => {
  // debounce 300ms → 后端过滤，回第 1 页（避免大库本地 filter 卡顿）
  clearTimeout(libSongsFilterTimer)
  libSongsFilterTimer = setTimeout(() => {
    libSongsKeyword = $('#lib-songs-keyword').value.trim()
    libSongsPage = 1
    loadLibSongs(false)
  }, 300)
})

// ---------- 曲库歌单（Navidrome 歌单列表 + 详情可播放）----------
let libPlCache = null
async function loadLibPlaylists(force = false) {
  const grid = $('#lib-pl-grid')
  const status = $('#lib-pl-status')
  $('#lib-pl-home').hidden = false
  $('#lib-pl-detail').hidden = true
  if (!grid) return
  // 有缓存直接渲染，跳过实时 Navidrome /stats 往返，避免切换卡顿；force=true 强制重拉
  if (!force && libPlCache) { renderLibPlaylists(libPlCache); return }
  status.innerHTML = '<div class="status">加载中…</div>'
  grid.innerHTML = ''
  try {
    const d = await fetchJSON('/api/v1/navidrome/stats')
    libPlCache = d.playlists || []
    renderLibPlaylists(libPlCache)
  } catch (err) {
    status.innerHTML = `<div class="status err">${escapeHtml(err.message)}</div>`
  }
}
$('#lib-pl-keyword').addEventListener('input', () => { if (libPlCache) renderLibPlaylists(libPlCache) })
function renderLibPlaylists(pls) {
  const term = $('#lib-pl-keyword').value.trim().toLocaleLowerCase()
  if (term) pls = pls.filter(p => p.name.toLocaleLowerCase().includes(term))
  const grid = $('#lib-pl-grid')
  const status = $('#lib-pl-status')
  status.innerHTML = ''
  if (!pls.length) { grid.innerHTML = `<div class="empty">${term ? '没有匹配的歌单' : '暂无歌单'}</div>`; return }
  grid.innerHTML = pls.map((p) => playlistCardHtml({
    id: p.id, name: p.name,
    cover: p.coverArt ? `/api/v1/navidrome/cover/${encodeURIComponent(p.coverArt)}` : '',
    count: p.songCount, desc: `${p.owner || ''}${p.public ? ' · 公开' : ''}`,
    playKind: 'nav', hideCount: true,
  })).join('')
  // 卡片整体点击 → 进详情
  $$('#lib-pl-grid .pl-card').forEach((card) => card.addEventListener('click', () =>
    openLibPlaylistDetail(card.dataset.id, card.dataset.name)))
  // hover 播放按钮 → 整单播放（Navidrome 歌单需先取 /playlist/:id 的歌曲列表）
  bindPlaylistCards('#lib-pl-grid', async (card) => {
    const id = card.dataset.id, name = card.dataset.name
    toast(`加载《${name}》歌曲列表…`)
    try {
      const d = await fetchJSON(`/api/v1/navidrome/playlist/${encodeURIComponent(id)}`)
      playLibPlaylist({ name }, d.songs)
    } catch (err) { toast(`播放失败：${err.message}`) }
  })
}
async function openLibPlaylistDetail(id, name) {
  const el = $('#lib-pl-detail')
  $('#lib-pl-home').hidden = true
  el.hidden = false
  el.dataset.playlistId = id
  el.innerHTML = '<div class="status">加载中…</div>'
  try {
    const d = await fetchJSON(`/api/v1/navidrome/playlist/${encodeURIComponent(id)}`)
    const songs = d.songs || []
    const meta = `${d.songCount || 0} 首歌曲${d.owner ? ' · ' + escapeHtml(d.owner) : ''}${d.public ? ' · 公开' : ''}`
    el.innerHTML = `
      <button class="back-btn" id="lib-pl-back" style="margin-bottom:10px">← 返回歌单列表</button>
      ${playlistDetailHeaderHtml({ cover: d.coverArt ? `/api/v1/navidrome/cover/${encodeURIComponent(d.coverArt)}` : '', name: d.name || name, desc: d.comment || '', meta, editable: true })}
      <div id="lib-pl-songs"></div>`
    renderLibPlaylistSongs(songs)
    $('#lib-pl-back').addEventListener('click', () => { el.hidden = true; $('#lib-pl-home').hidden = false })
    bindDetailHeader('#lib-pl-detail', () => playLibPlaylist({ name: d.name || name, cover: d.coverArt ? `/api/v1/navidrome/cover/${encodeURIComponent(d.coverArt)}` : '' }, songs), () => {
      enterDetailEdit('#lib-pl-detail', d.name || name, d.comment || '', async (n, dd) => {
        await fetchJSON('/api/v1/navidrome/playlist/update?id=' + encodeURIComponent(id), {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: n, desc: dd }),
        })
        toast('歌单已更新')
        openLibPlaylistDetail(id, n) // 刷新详情
      })
    }, () => {
      // 删除歌单
      if (!confirm(`确定删除歌单「${d.name || name}」？此操作不可恢复。`)) return
      fetchJSON(`/api/v1/navidrome/playlist/${encodeURIComponent(id)}`, { method: 'DELETE' })
        .then(() => { toast('歌单已删除'); libPlCache = null; $('#lib-pl-detail').hidden = true; $('#lib-pl-home').hidden = false; loadLibPlaylists(true) })
        .catch((e) => toast(`删除失败：${e.message}`))
    })
  } catch (err) {
    el.innerHTML = `<div class="status err">${escapeHtml(err.message)}</div>`
  }
}
// 渲染曲库歌单详情的歌曲列表（带移出按钮 + 播放次数）
function renderLibPlaylistSongs(songs) {
  const box = $('#lib-pl-songs')
  if (!box) return
  if (!songs.length) { box.innerHTML = '<div class="empty">歌单内暂无歌曲</div>'; return }
  box.className = 'lib-songs-compact'
  box.innerHTML = songs.map((s) => libSongRowHtml(s, { removable: true })).join('')
  bindLibSongPlay(box, songs)
  // 移出歌单
  box.querySelectorAll('.lib-song-remove').forEach((b) => b.addEventListener('click', async (e) => {
    e.stopPropagation()
    const songId = b.dataset.id
    const row = b.closest('.lib-song-card')
    const title = row?.querySelector('.lib-song-title')?.textContent || '该歌曲'
    if (!confirm(`确定将「${title}」移出歌单？`)) return
    const plId = $('#lib-pl-detail').dataset.playlistId
    try {
      await fetchJSON(`/api/v1/navidrome/playlist/${encodeURIComponent(plId)}/remove`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ song_id: songId }),
      })
      row?.remove()
      toast('已移出歌单')
      // songCount 同步减一（刷新歌单列表缓存下次进入生效）
      const cnt = $('#lib-pl-detail .pl-detail-desc')?.textContent
      // 重新拉取详情更新计数
      openLibPlaylistDetail(plId, $('#lib-pl-detail .pl-detail-name')?.textContent || '')
    } catch (err) { toast(`移出失败：${err.message}`) }
  }))
}

// ---------- 设置子页 ----------
function switchSettingsSub(sub) {
  const settings = $('#settings-general')
  settings.hidden = sub === 'library'
  $('#settings-library').hidden = sub !== 'library'
  if (sub === 'library') loadLibraryConnection()
  if (sub === 'download' || sub === 'scrape') {
    settings.innerHTML = '<div class="empty">加载中…</div>'
    loadSettingsOriginal()
  }
  if (sub === 'general') {
    settings.innerHTML = '<div id="shelf-preferences" class="set-card"></div>'
    homeShelves.editor($('#shelf-preferences'))
  }
}
initMenuGroups()
initTheme()
resetPlayerCover()
let homeLoad = 0
async function loadHome() {
  const el = $('#home-recommend'), request = ++homeLoad
  try {
    const [shelves, stats] = await Promise.all([fetchJSON('/api/v1/navidrome/home-shelves'),fetchJSON('/api/v1/navidrome/stats').catch(()=>({playlists:[]}))])
    if (request !== homeLoad) return
    const pref=homeShelves.read()
    el.innerHTML = '<section class="home-mixes" aria-label="推荐播放"></section><section class="home-playlists" hidden></section><section class="home-shelves" aria-label="精选栏目"></section>'
    const mixes = el.querySelector('.home-mixes'), right = el.querySelector('.home-shelves')
    function mix(title, sub, tracks, kind) {
      const card = document.createElement('button'); card.type = 'button'; card.className = `home-hero hero-${kind}`
      card.onclick = () => playLibPlaylist({name:title, cover:tracks[0].coverArt ? '/api/v1/navidrome/cover/'+encodeURIComponent(tracks[0].coverArt) : ''}, tracks)
      const copy = document.createElement('span'); copy.className = 'hero-copy'
      const note = document.createElement('small'), name = document.createElement('strong'), play = document.createElement('span')
      note.textContent = sub; name.textContent = title; play.className = 'hero-play'; play.textContent = '▶  播放'; copy.append(note,name,play)
      const art = document.createElement('span'); art.className = 'hero-covers'; art.setAttribute('aria-hidden','true')
      const covers = [...new Set(tracks.map(t=>t.coverArt).filter(Boolean))].slice(0,kind==='daily'?3:1)
      for (const cover of covers) { const image = new Image(); image.alt = ''; image.src = '/api/v1/navidrome/cover/'+encodeURIComponent(cover); image.onerror = () => image.remove(); art.append(image) }
      card.append(art,copy); mixes.append(card)
    }
    const favoriteCover = shelves.favorites[0]?.coverArt
    const daily = [...shelves.library]
    const distinct = favoriteCover && daily[0]?.coverArt === favoriteCover ? daily.findIndex(t => t.coverArt && t.coverArt !== favoriteCover) : -1
    if (distinct > 0) daily.unshift(daily.splice(distinct,1)[0])
    if (daily.length) mix('每日推荐','从曲库挑选的好歌',daily,'daily')
    if (shelves.favorites.length) mix('心动模式','重温你收藏的歌曲',shelves.favorites,'heart')
    if (!mixes.children.length) mixes.textContent = '同步曲库后显示推荐歌曲。'
    if (stats.playlists.length) {
      const section = el.querySelector('.home-playlists'); section.hidden = false
      section.innerHTML = '<div class="home-section-head"><h2>歌单</h2><button type="button">查看全部</button></div><div id="home-playlist-grid" class="pl-grid"></div>'
      section.querySelector('button').onclick = () => openLibraryView('lib-playlists')
      const grid = $('#home-playlist-grid')
      grid.innerHTML = stats.playlists.slice(0,8).map(p => playlistCardHtml({id:p.id,name:p.name,count:p.songCount,playKind:'nav',cover:p.coverArt ? '/api/v1/navidrome/cover/'+encodeURIComponent(p.coverArt) : ''})).join('')
      grid.querySelectorAll('.pl-card').forEach(card => { card.onclick = () => { openLibraryView('lib-playlists'); openLibPlaylistDetail(card.dataset.id,card.dataset.name) } })
      bindPlaylistCards('#home-playlist-grid', async card => {
        try { const d=await fetchJSON('/api/v1/navidrome/playlist/'+encodeURIComponent(card.dataset.id)); playLibPlaylist({name:card.dataset.name,cover:card.querySelector('img')?.src || ''},d.songs) }
        catch (err) { toast(`播放失败：${err.message}`) }
      })
    }
    for(const key of pref.order){const songs=shelves[key];if(!pref.enabled || pref.hidden.includes(key) || !songs?.length)continue
      const section=document.createElement('section'),title=document.createElement('h2'),items=document.createElement('div');title.textContent=homeShelves.titles[key];items.className=pref.large.includes(key)?'rec-large':'rec-small';
      for(const song of songs){const b=document.createElement('button');b.className='rec-song'; b.onclick=()=>playLibSong(song);const art=document.createElement('span');art.className='mix-art';art.innerHTML=coverHtml(song.coverArt ? '/api/v1/navidrome/cover/'+encodeURIComponent(song.coverArt) : '', song.title, 'rec-img', 'rec-placeholder'); const copy=document.createElement('span'),name=document.createElement('strong'),by=document.createElement('small');name.textContent=song.title;by.textContent=song.artist;copy.append(name,by);b.append(art,copy);items.append(b)}section.append(title,items);right.append(section)
    }
    if(!right.children.length)right.textContent=pref.enabled?'暂无可显示的推荐栏目。':'推荐栏目已关闭。'
  }catch(err){if(request===homeLoad)el.textContent='加载推荐失败：'+err.message}
}
window.addEventListener('popstate', restoreMenuRoute)
window.addEventListener('hashchange', restoreMenuRoute)
restoreMenuRoute()
