(() => {
  const dialog = $('#track-info'), body = $('#track-info-body')
  const fields = [['title', '标题'], ['album', '专辑'], ['artist', '歌手'], ['genre', '流派'], ['date', '年份']]
  const editFields = [...fields, ['albumArtist', '专辑歌手'], ['trackNumber', '曲目编号'], ['discNumber', '碟片编号'], ['composer', '作曲'], ['comment', '备注'], ['lyrics', '歌词']]
  let visit = 0
  const element = (type, text, className) => {
    const node = document.createElement(type)
    if (text != null) node.textContent = text
    if (className) node.className = className
    return node
  }
  const button = (text, handler) => {
    const node = element('button', text, 'back-btn')
    node.type = 'button'; node.onclick = handler
    return node
  }
  const rows = (entries) => {
    const group = element('dl', null, 'track-info-group')
    for (const [label, value] of entries) {
      const row = element('div', null, 'track-info-row')
      row.append(element('dt', label), element('dd', value || '—'))
      group.append(row)
    }
    return group
  }
  const formatted = (n, fn) => Number.isFinite(n) && n > 0 ? fn(n) : ''
  function showInfo(item, info, message, path, active) {
    const isNav = item.kind === 'nav'
    const duration = formatted(Number(info.duration), fmtTime)
    body.replaceChildren()
    if (isNav && info.editable) body.append(button('歌曲刮削', () => showEditor(item, info, path, active)))
    else if (message) body.append(element('p', message, 'hint'))
    body.append(rows([...fields.map(([key, label]) => [label, info[key]]), ['时长', duration]]))
    body.append(rows([
      ['大小', formatted(info.size, n => `${(n / 1e6).toFixed(2)} MB`)],
      ['格式', String(info.format || info.suffix || '').toUpperCase()],
      ['码率', formatted(info.bitRate, n => `${Math.round(n)} kbps`)],
      ['采样率', formatted(info.sampleRate, n => `${n} Hz`)],
      ['声道', info.channels],
    ]))
    if (isNav) body.append(rows([
      ['曲库路径', info.navidromePath || info.pathNotice || 'Navidrome 未返回文件路径'],
      ['本地路径', info.localDisplayPath || info.path || '未定位到映射文件'],
    ]))
  }
  function showEditor(item, info, path, active) {
    const form = element('form', null, 'track-edit-form')
    const note = element('p', '从网络搜索后可选用候选歌曲的信息，也可手动修改。只有点击保存才写回当前文件。', 'hint')
    const status = element('p', '', 'hint'); status.setAttribute('role', 'status')
    const candidateList = element('div', null, 'track-candidates')
    const inputs = new Map()
    const keyword = element('input'); keyword.type = 'search'; keyword.maxLength = 150
    keyword.value = `${info.title || ''} ${info.artist || ''}`.trim().slice(0, 150)
    keyword.setAttribute('aria-label', '搜索候选歌曲')
    const searchBar = element('div', null, 'track-search')
    const search = button('搜索候选', async () => {
      const q = keyword.value.trim()
      if (!q) return
      search.disabled = true; candidateList.replaceChildren(); status.textContent = '正在搜索…'
      try {
        const data = await fetchJSON('/api/v1/search/aggregate?' + new URLSearchParams({ keyword: q, limit: '4' }))
        if (!active() || !form.isConnected) return
        const entries = (data.results || []).flatMap(p => p.ok ? (p.list || []).map(s => [p.platform, s]) : []).slice(0, 20)
        status.textContent = entries.length ? '选择候选填入标题、歌手和专辑，不会直接写入。' : '没有找到候选歌曲。'
        for (const [platform, song] of entries) {
          const candidate = button(`${song.name || '未命名'} · ${song.singer || '未知歌手'} · ${song.albumName || song.album || '未知专辑'} · ${PLATFORM_NAME[platform] || platform}`, () => {
            for (const [key, value] of [['title', song.name], ['artist', song.singer], ['album', song.albumName || song.album]]) {
              if (typeof value === 'string' && value) inputs.get(key).value = value
            }
            status.textContent = '已填入候选信息，请核对后保存。'
          })
          candidateList.append(candidate)
        }
      } catch (e) { if (active() && form.isConnected) status.textContent = `搜索失败：${e.message}` }
      finally { search.disabled = false }
    })
    keyword.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); search.click() } })
    searchBar.append(keyword, search)
    form.append(note, searchBar, candidateList, status)
    for (const [key, label] of editFields) {
      const row = element('label', null, 'track-edit-row')
      const input = element(key === 'lyrics' ? 'textarea' : 'input')
      input.value = info[key] ?? ''; inputs.set(key, input)
      row.append(element('span', label), input); form.append(row)
    }
    const actions = element('div', null, 'set-actions track-edit-actions')
    const cancel = button('取消', () => showInfo(item, info, '', path, active))
    const save = element('button', '保存'); save.type = 'submit'
    actions.append(cancel, save); form.append(actions)
    form.onsubmit = async event => {
      event.preventDefault()
      if (save.disabled) return
      const tags = Object.fromEntries([...inputs].filter(([key, input]) => input.value !== String(info[key] ?? '')).map(([key, input]) => [key, input.value]))
      if (!Object.keys(tags).length) { status.textContent = '没有需要保存的修改。'; return }
      save.disabled = cancel.disabled = true
      status.textContent = '正在写入原文件，完成后会刷新曲库…'
      try {
        const updated = await fetchJSON(`${path}/metadata`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ fingerprint: info.fingerprint, tags }) })
        libPlCache = null
        if (!active()) return
        $('#track-info-heading').textContent = updated.title || info.title || '未命名'
        showInfo(item, { ...info, ...updated }, '', path, active)
        toast('已写回歌曲文件')
      } catch (e) { if (active()) { status.textContent = e.message; status.scrollIntoView({ block: 'nearest' }) } }
      finally { save.disabled = cancel.disabled = false }
    }
    body.replaceChildren(form)
  }
  async function openInfo(item = playQueue[playIndex]) {
    if (!item || !['nav', 'net'].includes(item.kind)) { toast('当前没有可查看的歌曲'); return }
    const local = item.kind === 'nav'
    const [title, ...artist] = (item.label || '').split(' - ')
    const data = item.song || item.musicInfo || {}
    const fallback = { ...data, title: data.title || data.name || title, artist: data.artist || data.singer || artist.join(' - '), album: data.album || data.albumName, duration: data.duration || (item === playQueue[playIndex] ? $('#global-audio').duration : null) }
    const path = `/api/v1/local-tracks/${encodeURIComponent(item.id)}`
    const current = ++visit, active = () => current === visit && dialog.open
    $('#track-info-heading').textContent = fallback.title || '未命名'
    if (!dialog.open) dialog.showModal()
    if (!local) { showInfo(item, fallback, '', path, active); return }
    const info = { ...fallback, path: '', pathNotice: '正在读取…' }
    let message = '正在读取本地文件…'
    // Render each result independently, so the original path does not wait on a file probe.
    let pending = 2
    const render = () => {
      if (!active()) return
      $('#track-info-heading').textContent = info.title || fallback.title || '未命名'
      showInfo(item, { ...info, editable: info.editable && !pending }, message, path, active)
    }
    render()
    await Promise.all([
      fetchJSON(`${path}/path`).then(result => {
        info.navidromePath = result.navidromePath
        info.pathNotice = ''
      }, () => { info.pathNotice = '读取 Navidrome 路径失败' }).finally(() => { pending--; render() }),
      fetchJSON(path).then(result => {
        Object.assign(info, result)
        message = result.editable ? '' : '该格式目前只支持查看，不能写回。'
      }, e => { message = `未读取到本地文件：${e.message} · 下方为曲库中的信息。` }).finally(() => { pending--; render() }),
    ])
  }
  $('#gp-track-info').onclick = () => void openInfo()
  $('#track-info-close').onclick = () => dialog.close()
  dialog.addEventListener('close', () => { if (!dialog.open) { ++visit; body.replaceChildren() } })
  dialog.addEventListener('click', e => {
    const box = dialog.getBoundingClientRect()
    if (e.target === dialog && (e.clientX < box.left || e.clientX > box.right || e.clientY < box.top || e.clientY > box.bottom)) dialog.close()
  })
  window.openLibraryTrackInfo = song => openInfo({ kind: 'nav', id: song.id, song })
})()
