(() => {
  'use strict'

  const host = document.getElementById('music-scraper-app')
  if (!host) return

  const FIELDS = [
    { key: 'cover', label: '歌曲图片', group: 'content' },
    { key: 'lyrics', label: '歌词', group: 'content' },
    { key: 'title', label: '标题', group: 'content' },
    { key: 'album', label: '专辑', group: 'content' },
    { key: 'artist', label: '艺人', group: 'content' },
    { key: 'genre', label: '流派', group: 'content' },
    { key: 'tags', label: '标签', group: 'content' },
    { key: 'albumArtist', label: '专辑艺人', group: 'tags' },
    { key: 'date', label: '发行日期', group: 'tags' },
    { key: 'trackNumber', label: '曲目号', group: 'tags' },
    { key: 'trackTotal', label: '曲目总数', group: 'tags' },
    { key: 'discNumber', label: '碟片号', group: 'tags' },
    { key: 'discTotal', label: '碟片总数', group: 'tags' },
    { key: 'composer', label: '作曲', group: 'tags' },
    { key: 'lyricist', label: '作词', group: 'tags' },
    { key: 'language', label: '语言', group: 'tags' },
    { key: 'isrc', label: 'ISRC', group: 'tags' },
    { key: 'bpm', label: 'BPM', group: 'tags' },
    { key: 'compilation', label: '合辑', group: 'tags' },
    { key: 'publisher', label: '发行方', group: 'tags' },
    { key: 'copyright', label: '版权', group: 'tags' },
    { key: 'comment', label: '备注', group: 'tags' },
  ]
  const FIELD_LABELS = new Map(FIELDS.map(field => [field.key, field.label]))

  const state = {
    initialized: false,
    loaded: false,
    roots: [],
    root: '',
    path: '',
    parent: null,
    directories: [],
    files: [],
    audioCount: 0,
    selectedFiles: new Set(),
    selectedDirs: new Map(),
    fields: new Set(FIELDS.filter(field => field.batch !== false).map(field => field.key)),
    browseSeq: 0,
    loading: false,
    starting: false,
    customTags: '',
    job: null,
    jobTimer: null,
    error: '',
  }

  const $id = id => document.getElementById(id)
  const fmtSize = bytes => {
    const value = Number(bytes)
    if (!Number.isFinite(value) || value <= 0) return '—'
    if (value >= 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)} MB`
    if (value >= 1024) return `${Math.round(value / 1024)} KB`
    return `${value} B`
  }
  const statusLabel = status => ({ updated: '已更新', skipped: '已跳过', failed: '失败' }[status] || status)
  const fieldLabels = keys => keys.map(key => FIELD_LABELS.get(key) || key).join('、') || '—'
  const displayValue = value => value === 0 ? '0' : value === null || value === undefined || value === '' ? '—' : String(value)
  const formatDuration = seconds => {
    const total = Math.max(0, Math.floor(Number(seconds) || 0))
    return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`
  }
  let infoSeq = 0

  function element(tag, text, className) {
    const node = document.createElement(tag)
    if (text !== undefined && text !== null) node.textContent = text
    if (className) node.className = className
    return node
  }

  function infoRows(entries) {
    const list = element('dl', null, 'scraper-info-grid')
    for (const [label, value] of entries) {
      const row = element('div', null, 'scraper-info-row')
      row.append(element('dt', label), element('dd', value))
      list.append(row)
    }
    return list
  }

  function renderFileInfo(info, root, pathValue, notice = '') {
    const body = $id('scraper-info-body')
    if (!body) return
    const title = info.title || String(pathValue || '').split('/').pop() || '歌曲信息'
    const titleNode = $id('scraper-info-title')
    if (titleNode) titleNode.textContent = title
    const pathNode = $id('scraper-info-path')
    if (pathNode) {
      pathNode.textContent = [info.localDisplayPath || info.path, info.format ? String(info.format).toUpperCase() : '']
        .filter(Boolean).join(' · ')
    }
    const hero = element('div', null, 'scraper-info-hero')
    const cover = element('div', null, 'scraper-info-cover')
    const placeholder = element('span', '无内嵌封面')
    if (info.hasArtwork) {
      const image = document.createElement('img')
      image.alt = `${title} 封面`
      image.src = `/api/v1/music-scraper/cover?root=${encodeURIComponent(root)}&path=${encodeURIComponent(pathValue)}&v=${encodeURIComponent(info.fingerprint || '')}`
      image.onerror = () => { image.remove(); placeholder.hidden = false }
      placeholder.hidden = true
      cover.append(image, placeholder)
    } else {
      cover.append(placeholder)
    }
    const summary = element('div', null, 'scraper-info-summary')
    summary.append(
      element('strong', title),
      element('span', `格式：${String(info.format || '未知').toUpperCase()} · ${fmtSize(info.size)}`),
      element('span', info.editable ? '可写回（MP3 / FLAC）' : '只读 / 不支持安全写回'),
    )
    hero.append(cover, summary)
    const fileSection = element('section', null, 'scraper-info-section')
    fileSection.append(element('h3', '文件信息'), infoRows([
      ['文件名', info.fileName || String(pathValue || '').split('/').pop() || '—'],
      ['位置', info.localDisplayPath || info.path || '—'],
      ['大小', fmtSize(info.size)],
      ['时长', formatDuration(info.duration)],
      ['码率', info.bitRate ? `${Math.round(info.bitRate)} kbps` : '—'],
      ['采样率', info.sampleRate ? `${Number(info.sampleRate) / 1000} kHz` : '—'],
      ['声道', displayValue(info.channels)],
      ['位深', info.bitDepth ? `${info.bitDepth} bit` : '—'],
      ['可写回', info.editable ? '是（仅 MP3 / FLAC 安全写回）' : '否'],
    ]))
    const editable = !!info.editable
    const writable = new Set(Array.isArray(info.capabilities?.writableFields) ? info.capabilities.writableFields : [])
    const allowCover = editable && info.capabilities?.cover?.write !== false
    const originalValue = key => {
      const value = info[key]
      return value === null || value === undefined ? '' : String(value)
    }
    const form = element('form', null, 'scraper-info-form')
    const tagSection = element('section', null, 'scraper-info-section')
    tagSection.append(element('h3', editable ? '歌曲标签（可手动修改）' : '歌曲标签（只读）'))
    if (!editable) tagSection.append(element('p', '当前文件不支持安全写回，仅可查看。', 'scraper-info-notice'))
    const editGrid = element('div', null, 'scraper-info-edit-grid')
    const inputs = new Map()
    for (const field of FIELDS.filter(item => item.key !== 'cover' && item.key !== 'lyrics')) {
      const label = element('label', null, 'scraper-info-field')
      label.append(element('span', field.label))
      const input = document.createElement('input')
      input.type = 'text'
      input.value = originalValue(field.key)
      input.disabled = !editable || !writable.has(field.key)
      input.dataset.tag = field.key
      input.setAttribute('aria-label', field.label)
      if (field.key === 'tags') input.placeholder = '多个标签用 ; 或 , 分隔'
      inputs.set(field.key, input)
      label.append(input)
      editGrid.append(label)
    }
    tagSection.append(editGrid)
    const lyricsLabel = element('label', null, 'scraper-info-lyrics-field')
    lyricsLabel.append(element('span', '歌词'))
    const lyricsInput = document.createElement('textarea')
    lyricsInput.rows = 6
    lyricsInput.value = typeof info.lyrics === 'string' ? info.lyrics : ''
    lyricsInput.disabled = !editable || !writable.has('lyrics')
    lyricsInput.dataset.tag = 'lyrics'
    lyricsInput.setAttribute('aria-label', '内嵌歌词')
    lyricsLabel.append(lyricsInput)
    tagSection.append(lyricsLabel)
    let pendingCover = null
    if (allowCover) {
      const coverRow = element('div', null, 'scraper-info-cover-edit')
      coverRow.append(element('span', '更换封面'))
      const coverInput = document.createElement('input')
      coverInput.type = 'file'
      coverInput.accept = 'image/jpeg,image/png'
      const coverNote = element('span', info.hasArtwork ? '当前已有内嵌封面' : '当前无内嵌封面', 'hint')
      coverInput.onchange = () => {
        const file = coverInput.files?.[0]
        if (!file) return
        if (file.size > 5 * 1024 * 1024) {
          coverNote.textContent = '封面不能超过 5 MiB'
          coverInput.value = ''
          return
        }
        if (file.type !== 'image/jpeg' && file.type !== 'image/png') {
          coverNote.textContent = '仅支持 JPEG / PNG 封面'
          coverInput.value = ''
          return
        }
        const reader = new FileReader()
        reader.onload = () => {
          const result = String(reader.result || '')
          const comma = result.indexOf(',')
          if (comma < 0) {
            coverNote.textContent = '读取封面失败'
            return
          }
          pendingCover = { mimeType: file.type, base64: result.slice(comma + 1) }
          coverNote.textContent = `已选择新封面：${file.name}`
        }
        reader.onerror = () => { coverNote.textContent = '读取封面失败' }
        reader.readAsDataURL(file)
      }
      coverRow.append(coverInput, coverNote)
      tagSection.append(coverRow)
    }
    const actions = element('div', null, 'scraper-info-actions')
    const save = element('button', '保存修改', 'scraper-primary scraper-info-save')
    save.type = 'submit'
    save.disabled = !editable
    const reset = element('button', '重置', 'back-btn')
    reset.type = 'button'
    reset.onclick = () => { if (!save.disabled) renderFileInfo(info, root, pathValue) }
    const status = element('span', notice || (editable ? '修改后点击「保存修改」写回原文件' : '当前文件不可写'), 'scraper-info-save-status')
    actions.append(save, reset, status)
    form.append(tagSection, actions)
    form.onsubmit = async event => {
      event.preventDefault()
      if (!editable || save.disabled) return
      const tags = {}
      for (const [key, input] of inputs) {
        if (input.value === originalValue(key)) continue
        const next = input.value.trim()
        tags[key] = next === '' ? null : next
      }
      if (lyricsInput.value !== originalValue('lyrics')) {
        const next = lyricsInput.value
        tags.lyrics = next.trim() === '' ? null : next
      }
      if (!Object.keys(tags).length && !pendingCover) {
        status.textContent = '没有需要保存的修改。'
        return
      }
      save.disabled = true
      status.textContent = '正在保存并写回原文件…'
      try {
        const payload = { root, path: pathValue, fingerprint: info.fingerprint }
        if (Object.keys(tags).length) payload.tags = tags
        if (pendingCover) payload.cover = pendingCover
        const updated = await fetchJSON('/api/v1/music-scraper/file-info', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        })
        if (!$id('scraper-info')?.open) return
        renderFileInfo(updated, root, pathValue, '已保存并写回原文件')
      } catch (error) {
        status.textContent = `保存失败：${error.message || '未知错误'}`
        save.disabled = false
      }
    }
    body.replaceChildren(hero, fileSection, form)
  }

  async function openFileInfo(root, pathValue, fallbackName) {
    const dialog = $id('scraper-info')
    const body = $id('scraper-info-body')
    if (!dialog || !body) return
    const seq = ++infoSeq
    const titleNode = $id('scraper-info-title')
    if (titleNode) titleNode.textContent = fallbackName || String(pathValue || '').split('/').pop() || '歌曲信息'
    const pathNode = $id('scraper-info-path')
    if (pathNode) pathNode.textContent = pathValue || ''
    body.replaceChildren(element('p', '正在读取当前歌曲信息…', 'scraper-info-notice'))
    if (!dialog.open) dialog.showModal()
    try {
      const info = await fetchJSON('/api/v1/music-scraper/file-info', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ root, path: pathValue }),
        cache: 'no-store',
      })
      if (seq !== infoSeq || !dialog.open) return
      renderFileInfo(info, root, pathValue)
    } catch (error) {
      if (seq !== infoSeq || !dialog.open) return
      body.replaceChildren(element('p', `无法读取歌曲信息：${error.message || '未知错误'}`, 'scraper-info-notice err'))
    }
  }

  function buildShell() {
    host.innerHTML = `
      <div class="scraper-topline">
        <div class="scraper-root-row">
          <label for="scraper-root-select">曲库目录</label>
          <select id="scraper-root-select" aria-label="选择曲库目录"></select>
          <span id="scraper-root-path" class="hint"></span>
        </div>
        <button type="button" id="scraper-refresh" class="back-btn">刷新目录</button>
      </div>
      <p id="scraper-status" class="status scraper-status" role="status"></p>
      <div class="scraper-layout">
        <section class="scraper-card scraper-browser" aria-labelledby="scraper-browser-title">
          <header class="scraper-card-head">
            <div class="scraper-card-title"><span class="scraper-step">01</span><h2 id="scraper-browser-title">选择目录或歌曲文件</h2></div>
            <span id="scraper-selection-summary" class="scraper-selection" role="status">已选 0 首</span>
          </header>
          <nav id="scraper-breadcrumb" class="scraper-breadcrumb" aria-label="当前目录"></nav>
          <div class="scraper-browser-actions">
            <button type="button" id="scraper-select-current" class="back-btn">选择当前目录全部</button>
            <button type="button" id="scraper-clear-selection" class="back-btn">清空选择</button>
            <span class="hint">勾选文件夹会包含其子目录中的全部音频</span>
          </div>
          <div id="scraper-list" class="scraper-list" role="list"></div>
        </section>
        <section class="scraper-card scraper-options" aria-labelledby="scraper-options-title">
          <header class="scraper-card-head">
            <div class="scraper-card-title"><span class="scraper-step">02</span><h2 id="scraper-options-title">选择刮削内容</h2></div>
            <div class="scraper-field-actions">
              <button type="button" id="scraper-fields-all" class="back-btn">全选</button>
              <button type="button" id="scraper-fields-none" class="back-btn">清空</button>
            </div>
          </header>
          <div class="scraper-field-section">
            <h3>核心内容</h3>
            <div id="scraper-fields-content" class="scraper-field-grid"></div>
          </div>
          <details class="scraper-field-section scraper-tags-details" open>
            <summary><h3>标签</h3><span class="hint">专辑艺人、日期、曲目、作曲等</span></summary>
            <div id="scraper-fields-tags" class="scraper-field-grid"></div>
          </details>
          <div class="scraper-custom-tags">
            <label for="scraper-custom-tags">批量自定义标签（可选）</label>
            <input id="scraper-custom-tags" type="text" maxlength="4096" placeholder="多个标签用 ; 或 , 分隔，例如：通勤必听;华语;夜晚" autocomplete="off">
            <p class="hint">填写后会合并写入所选歌曲的「标签」字段，保留原有标签并自动勾选「标签」。</p>
          </div>
          <div class="scraper-run-row">
            <button type="button" id="scraper-start" class="scraper-primary">开始自动刮削</button>
            <span id="scraper-job-status" class="hint" role="status"></span>
          </div>
          <progress id="scraper-progress" class="scraper-progress" hidden max="1" value="0"></progress>
          <div id="scraper-results" class="scraper-results" aria-live="polite"></div>
        </section>
      </div>`
  }

  function setStatus(text, error = false) {
    const node = $id('scraper-status')
    if (!node) return
    node.textContent = text || ''
    node.classList.toggle('err', !!error)
    node.classList.toggle('ok', !!text && !error)
  }

  function setJobStatus(text, error = false) {
    const node = $id('scraper-job-status')
    if (!node) return
    node.textContent = text || ''
    node.classList.toggle('err', !!error)
  }

  function activeRoot() {
    return state.roots.find(root => root.id === state.root) || null
  }

  function isUnder(pathValue, parent) {
    if (parent === '') return true
    return pathValue === parent || pathValue.startsWith(parent + '/')
  }

  function coveredByDir(pathValue) {
    for (const dir of state.selectedDirs.keys()) {
      if (isUnder(pathValue, dir)) return true
    }
    return false
  }

  function selectedCount() {
    let count = 0
    for (const [dir, dirCount] of state.selectedDirs) {
      const covered = [...state.selectedDirs.keys()].some(other => other !== dir && isUnder(dir, other))
      if (!covered) count += Number(dirCount) || 0
    }
    for (const file of state.selectedFiles) {
      if (!coveredByDir(file)) count += 1
    }
    return count
  }

  function updateSelectionSummary() {
    const count = selectedCount()
    const summary = $id('scraper-selection-summary')
    if (summary) summary.textContent = `已选 ${count} 首`
    const selectCurrent = $id('scraper-select-current')
    if (selectCurrent) {
      const current = state.path || ''
      const currentSelected = state.selectedDirs.has(current)
      selectCurrent.textContent = currentSelected ? '取消选择当前目录' : `选择当前目录全部（${state.audioCount} 首）`
      selectCurrent.disabled = state.loading || !state.root
    }
    updateStartButton()
  }

  function updateStartButton() {
    const button = $id('scraper-start')
    if (!button) return
    const running = state.starting || state.job?.status === 'running'
    button.disabled = running || state.loading || selectedCount() === 0 || state.fields.size === 0
    button.textContent = running ? '正在刮削…' : '开始自动刮削'
  }

  function renderRoots() {
    const select = $id('scraper-root-select')
    if (!select) return
    select.replaceChildren(...state.roots.map(root => new Option(`${root.name} · ${root.localPath}`, root.id)))
    if (state.root) select.value = state.root
    select.disabled = state.loading || state.roots.length <= 1
    const active = activeRoot()
    const pathLabel = $id('scraper-root-path')
    if (pathLabel) pathLabel.textContent = active ? `本地目录：${active.localPath}` : ''
  }

  function renderBreadcrumb() {
    const nav = $id('scraper-breadcrumb')
    if (!nav) return
    const root = activeRoot()
    const crumbs = [{ label: root?.name || '曲库', path: '' }]
    let current = ''
    for (const part of state.path.split('/').filter(Boolean)) {
      current = current ? `${current}/${part}` : part
      crumbs.push({ label: part, path: current })
    }
    nav.replaceChildren(...crumbs.map((crumb, index) => {
      const button = document.createElement('button')
      button.type = 'button'
      button.className = 'scraper-crumb'
      button.textContent = crumb.label
      if (index === crumbs.length - 1) button.setAttribute('aria-current', 'page')
      button.onclick = () => { if (!state.loading) void loadBrowse(crumb.path, state.root) }
      return button
    }))
  }

  function renderSelectionCheckbox(checked, disabled, onChange, label) {
    const input = document.createElement('input')
    input.type = 'checkbox'
    input.checked = checked
    input.disabled = disabled || state.loading
    input.setAttribute('aria-label', label)
    input.onchange = () => onChange(input.checked)
    return input
  }

  function renderList() {
    const list = $id('scraper-list')
    if (!list) return
    const nodes = []
    if (state.error && !state.roots.length) {
      const empty = document.createElement('div')
      empty.className = 'scraper-empty'
      empty.textContent = state.error
      const link = document.createElement('a')
      link.href = '#/settings/scrape'
      link.textContent = '前往「系统设置 → 刮削」配置曲库目录映射'
      link.onclick = () => { /* navigation hash handled by app.js */ }
      empty.append(document.createElement('br'), link)
      list.replaceChildren(empty)
      return
    }
    if (!state.directories.length && !state.files.length) {
      const empty = document.createElement('div')
      empty.className = 'scraper-empty'
      empty.textContent = state.loading ? '正在读取目录…' : '当前目录没有子目录或音频文件'
      list.replaceChildren(empty)
      return
    }
    for (const directory of state.directories) {
      const row = document.createElement('div')
      row.className = 'scraper-row scraper-dir-row'
      row.setAttribute('role', 'listitem')
      const covered = [...state.selectedDirs.keys()].some(dir => dir !== directory.path && isUnder(directory.path, dir))
      const checkbox = renderSelectionCheckbox(state.selectedDirs.has(directory.path), covered, checked => {
        toggleDirectory(directory.path, directory.audioCount, checked)
      }, `选择目录 ${directory.name}`)
      const enter = document.createElement('button')
      enter.type = 'button'
      enter.className = 'scraper-row-name scraper-folder'
      enter.textContent = `📁 ${directory.name}`
      enter.title = '打开目录'
      enter.onclick = () => { if (!state.loading) void loadBrowse(directory.path, state.root) }
      const count = document.createElement('span')
      count.className = 'scraper-row-meta'
      count.textContent = `${directory.audioCount} 首`
      row.append(checkbox, enter, count)
      nodes.push(row)
    }
    for (const file of state.files) {
      const row = document.createElement('div')
      row.className = `scraper-row scraper-file-row${file.writable ? '' : ' is-readonly'}`
      row.setAttribute('role', 'listitem')
      const covered = coveredByDir(file.path)
      const checkbox = renderSelectionCheckbox(state.selectedFiles.has(file.path), covered || !file.writable, checked => {
        if (checked) state.selectedFiles.add(file.path)
        else state.selectedFiles.delete(file.path)
        renderList()
        updateSelectionSummary()
      }, `选择歌曲 ${file.name}`)
      if (!file.writable) checkbox.title = '仅支持单链接 MP3 / FLAC 写回'
      const name = document.createElement('span')
      name.className = 'scraper-row-name'
      const base = document.createElement('span')
      base.className = 'scraper-file-name'
      base.textContent = file.name
      name.append(base)
      const format = document.createElement('span')
      format.className = 'scraper-format'
      format.textContent = file.format
      const meta = document.createElement('span')
      meta.className = 'scraper-row-meta'
      meta.textContent = `${fmtSize(file.size)}${file.writable ? '' : ' · 只读'}`
      const infoButton = element('button', '信息', 'scraper-info-btn')
      infoButton.type = 'button'
      infoButton.title = '查看当前歌曲信息'
      infoButton.setAttribute('aria-label', `查看 ${file.name} 的信息`)
      infoButton.onclick = () => { void openFileInfo(state.root, file.path, file.name) }
      row.append(checkbox, name, format, meta, infoButton)
      nodes.push(row)
    }
    list.replaceChildren(...nodes)
  }

  function renderFields() {
    const groups = { content: $id('scraper-fields-content'), tags: $id('scraper-fields-tags') }
    for (const key of Object.keys(groups)) {
      const container = groups[key]
      if (!container) continue
      container.replaceChildren(...FIELDS.filter(field => field.group === key && field.batch !== false).map(field => {
        const label = document.createElement('label')
        label.className = 'scraper-field'
        const input = document.createElement('input')
        input.type = 'checkbox'
        input.checked = state.fields.has(field.key)
        input.onchange = () => {
          if (input.checked) state.fields.add(field.key)
          else state.fields.delete(field.key)
          updateStartButton()
        }
        const text = document.createElement('span')
        text.textContent = field.label
        label.append(input, text)
        return label
      }))
    }
  }

  function toggleDirectory(dir, count, checked) {
    if (coveredByDir(dir) && !state.selectedDirs.has(dir)) return
    if (checked) {
      for (const other of [...state.selectedDirs.keys()]) {
        if (other !== dir && isUnder(other, dir)) state.selectedDirs.delete(other)
      }
      for (const file of [...state.selectedFiles]) {
        if (isUnder(file, dir)) state.selectedFiles.delete(file)
      }
      state.selectedDirs.set(dir, Number(count) || 0)
    } else {
      state.selectedDirs.delete(dir)
    }
    renderList()
    updateSelectionSummary()
  }

  function toggleCurrentDirectory() {
    if (state.loading || !state.root) return
    const current = state.path || ''
    if (state.selectedDirs.has(current)) {
      state.selectedDirs.delete(current)
    } else {
      for (const other of [...state.selectedDirs.keys()]) {
        if (other !== current && isUnder(other, current)) state.selectedDirs.delete(other)
      }
      for (const file of [...state.selectedFiles]) {
        if (isUnder(file, current)) state.selectedFiles.delete(file)
      }
      state.selectedDirs.set(current, state.audioCount)
    }
    renderList()
    updateSelectionSummary()
  }

  function clearSelection() {
    state.selectedFiles.clear()
    state.selectedDirs.clear()
    renderList()
    updateSelectionSummary()
  }

  async function loadBrowse(pathValue = '', rootValue = state.root) {
    const seq = ++state.browseSeq
    state.loading = true
    state.error = ''
    setStatus('正在读取目录…')
    updateSelectionSummary()
    try {
      const params = new URLSearchParams()
      if (rootValue) params.set('root', rootValue)
      if (pathValue) params.set('path', pathValue)
      const query = params.toString()
      const data = await fetchJSON(`/api/v1/music-scraper/browse${query ? `?${query}` : ''}`, { cache: 'no-store' })
      if (seq !== state.browseSeq) return
      state.roots = data.roots || []
      state.root = data.root || ''
      state.path = data.path || ''
      state.parent = data.parent ?? null
      state.directories = data.directories || []
      state.files = data.files || []
      state.audioCount = Number(data.audioCount) || 0
      state.loading = false
      renderRoots()
      renderBreadcrumb()
      renderList()
      updateSelectionSummary()
      setStatus('')
    } catch (error) {
      if (seq !== state.browseSeq) return
      state.loading = false
      state.error = error.message || '读取目录失败'
      state.directories = []
      state.files = []
      state.audioCount = 0
      renderRoots()
      renderBreadcrumb()
      renderList()
      updateSelectionSummary()
      setStatus(state.error, true)
    }
  }

  function renderJob(job) {
    const progress = $id('scraper-progress')
    const status = $id('scraper-job-status')
    if (progress) {
      const total = Number(job.total) || 0
      progress.hidden = job.status === 'done' && !job.results.length
      progress.max = Math.max(1, total)
      progress.value = Math.min(Number(job.completed) || 0, progress.max)
    }
    if (status) {
      status.classList.remove('err')
      if (job.status === 'running') {
        status.textContent = job.total > 0 ? `正在刮削 ${job.completed}/${job.total}…` : '正在准备批量刮削…'
      } else if (job.status === 'done') {
        status.textContent = `完成：更新 ${job.updated} 首，跳过 ${job.skipped} 首，失败 ${job.failed} 首`
      } else {
        status.textContent = `任务失败：${job.error || '未知错误'}`
        status.classList.add('err')
      }
    }
    const list = $id('scraper-results')
    if (!list) return
    const items = Array.isArray(job.results) ? job.results : []
    if (!items.length && job.status !== 'running') {
      list.replaceChildren()
      return
    }
    const nodes = items.map(item => {
      const card = document.createElement('article')
      card.className = `scraper-result status-${item.status}`
      const head = document.createElement('div')
      head.className = 'scraper-result-head'
      const badge = document.createElement('span')
      badge.className = 'scraper-result-badge'
      badge.textContent = statusLabel(item.status)
      const name = document.createElement('strong')
      name.textContent = item.fileName || item.path || '未命名'
      name.title = item.path || ''
      const infoButton = element('button', '信息', 'scraper-info-btn')
      infoButton.type = 'button'
      infoButton.title = '查看当前歌曲信息'
      infoButton.setAttribute('aria-label', `查看 ${item.fileName || item.path} 的信息`)
      infoButton.onclick = () => { void openFileInfo(job.root || state.root, item.path, item.fileName) }
      head.append(badge, name, infoButton)
      card.append(head)
      if (item.matched) {
        const matched = document.createElement('p')
        matched.className = 'scraper-result-meta'
        matched.textContent = `匹配：${[item.matched.platform, item.matched.name, item.matched.singer].filter(Boolean).join(' · ')}${item.matched.album ? ` · ${item.matched.album}` : ''}`
        card.append(matched)
      }
      if (Array.isArray(item.changes) && item.changes.length) {
        const changes = document.createElement('p')
        changes.className = 'scraper-result-meta'
        changes.textContent = `标签变更：${item.changes.map(change => `${fieldLabels([change.field])} ${change.before ?? '—'} → ${change.after ?? '—'}`).join('；')}`
        card.append(changes)
      }
      if (item.applied?.length) {
        const applied = document.createElement('p')
        applied.className = 'scraper-result-meta'
        applied.textContent = `已写入：${fieldLabels(item.applied)}`
        card.append(applied)
      }
      if (item.missing?.length) {
        const missing = document.createElement('p')
        missing.className = 'scraper-result-meta'
        missing.textContent = `未获取：${fieldLabels(item.missing)}`
        card.append(missing)
      }
      if (item.error) {
        const error = document.createElement('p')
        error.className = 'scraper-result-error'
        error.textContent = item.error
        card.append(error)
      }
      return card
    })
    if (!nodes.length) {
      const notice = document.createElement('p')
      notice.className = 'hint'
      notice.textContent = '正在等待首个文件的结果…'
      nodes.push(notice)
    }
    list.replaceChildren(...nodes)
  }

  function pollJob(id) {
    clearTimeout(state.jobTimer)
    const tick = async () => {
      if (!state.job || state.job.id !== id) return
      try {
        const job = await fetchJSON(`/api/v1/music-scraper/jobs/${encodeURIComponent(id)}`, { cache: 'no-store' })
        if (!state.job || state.job.id !== id) return
        state.job = job
        renderJob(job)
        if (job.status === 'running') {
          state.jobTimer = setTimeout(() => { void tick() }, 700)
        } else {
          state.starting = false
          if (job.status === 'done') toast(`音乐刮削完成：更新 ${job.updated} 首`)
          updateStartButton()
        }
      } catch (error) {
        if (!state.job || state.job.id !== id) return
        state.starting = false
        setJobStatus(`任务状态读取失败：${error.message}`, true)
        updateStartButton()
      }
    }
    void tick()
  }

  async function startJob() {
    if (state.starting || state.job?.status === 'running' || state.loading) return
    if (!state.root) { setJobStatus('请先选择曲库目录', true); return }
    if (selectedCount() === 0) { setJobStatus('请先选择目录或歌曲文件', true); return }
    const customTags = state.customTags.trim()
    const fields = new Set(state.fields)
    if (customTags) fields.add('tags')
    if (!fields.size) { setJobStatus('请至少选择一项刮削内容', true); return }
    state.starting = true
    state.job = null
    setJobStatus('正在创建刮削任务…')
    const progress = $id('scraper-progress')
    if (progress) progress.hidden = true
    const results = $id('scraper-results')
    if (results) results.replaceChildren()
    updateStartButton()
    try {
      const job = await fetchJSON('/api/v1/music-scraper/jobs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          root: state.root,
          files: [...state.selectedFiles],
          directories: [...state.selectedDirs.keys()],
          fields: [...fields],
          ...(customTags ? { customTags } : {}),
        }),
      })
      state.job = job
      state.starting = false
      renderJob(job)
      updateStartButton()
      pollJob(job.id)
    } catch (error) {
      state.starting = false
      setJobStatus(error.message || '无法创建刮削任务', true)
      updateStartButton()
    }
  }

  function init() {
    if (state.initialized) return
    state.initialized = true
    buildShell()
    renderFields()
    $id('scraper-root-select')?.addEventListener('change', event => {
      state.root = event.target.value
      clearSelection()
      void loadBrowse('', state.root)
    })
    $id('scraper-refresh')?.addEventListener('click', () => {
      if (!state.loading) void loadBrowse(state.path, state.root)
    })
    $id('scraper-select-current')?.addEventListener('click', toggleCurrentDirectory)
    $id('scraper-clear-selection')?.addEventListener('click', clearSelection)
    $id('scraper-fields-all')?.addEventListener('click', () => {
      state.fields = new Set(FIELDS.filter(field => field.batch !== false).map(field => field.key))
      renderFields()
      updateStartButton()
    })
    $id('scraper-fields-none')?.addEventListener('click', () => {
      state.fields.clear()
      renderFields()
      updateStartButton()
    })
    $id('scraper-custom-tags')?.addEventListener('input', event => {
      state.customTags = event.target.value
      if (state.customTags.trim() && !state.fields.has('tags')) {
        state.fields.add('tags')
        renderFields()
      }
      updateStartButton()
    })
    $id('scraper-start')?.addEventListener('click', () => { void startJob() })
    $id('scraper-info-close')?.addEventListener('click', () => { $id('scraper-info')?.close() })
    $id('scraper-info')?.addEventListener('close', () => { infoSeq++ })
    updateStartButton()
  }

  window.musicScraper = action => {
    init()
    if (action === 'open' && (!state.loaded || !state.roots.length)) {
      state.loaded = true
      void loadBrowse('', state.root)
    }
  }
  init()
})()
