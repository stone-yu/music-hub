(() => {
  const dialog = $('#track-info'), body = $('#track-info-body')
  const workspace = $('#track-workspace'), left = $('#track-workspace-edit'), right = $('#track-workspace-candidates')
  const groups = [
    ['基本信息', [['title', '标题'], ['artist', '歌手'], ['album', '专辑'], ['albumArtist', '专辑歌手'], ['date', '发行日期'], ['genre', '流派']]],
    ['曲目与版权', [['trackNumber', '曲目编号'], ['trackTotal', '曲目总数'], ['discNumber', '碟片编号'], ['discTotal', '碟片总数'], ['composer', '作曲'], ['lyricist', '作词'], ['language', '语言'], ['isrc', 'ISRC'], ['bpm', 'BPM'], ['compilation', '合辑（0/1）'], ['publisher', '发行方'], ['copyright', '版权'], ['comment', '备注']]],
    ['原文件歌词', [['lyrics', '内嵌歌词']]],
  ]
  const fields = new Map(groups.flatMap(([, entries]) => entries))
  const legacy = new Set(['title', 'artist', 'album', 'albumArtist', 'date', 'genre', 'trackNumber', 'discNumber', 'composer', 'comment', 'lyrics'])
  let infoScope, workScope, working = false, dirty = () => false
  function el(tag, text, className) {
    const node = document.createElement(tag)
    if (text != null) node.textContent = text
    if (className) node.className = className
    return node
  }
  function button(text, action, className = 'back-btn') {
    const node = el('button', text, className)
    node.type = 'button'; node.onclick = action
    return node
  }
  function rows(entries) {
    const group = el('dl', null, 'track-info-group')
    for (const [label, value] of entries) {
      const row = el('div', null, 'track-info-row')
      row.append(el('dt', label), el('dd', value === 0 ? '0' : value || '—')); group.append(row)
    }
    return group
  }
  const selected = () => playQueue[playIndex]
  const trackPath = item => `/api/v1/local-tracks/${encodeURIComponent(item.id)}`
  function describe(item) {
    const data = item.song || item.musicInfo || {}
    const [title, ...artist] = (item.label || '').split(' - ')
    return { ...data, title: data.title || data.name || title, artist: data.artist || data.singer || artist.join(' - '), album: data.album || data.albumName,
      duration: data.duration || (item === selected() ? $('#global-audio').duration : null) }
  }
  function openInfo(item = selected()) {
    if (!item || !['nav', 'net'].includes(item.kind)) return toast('当前没有可查看的歌曲')
    infoScope?.abort()
    infoScope = undefined
    const fallback = describe(item), libraryTrack = item.kind === 'nav'
    const render = (info, pathStatus) => {
      $('#track-info-heading').textContent = info.title || '未命名'
      const details = [
        ['大小', info.size > 0 ? `${(info.size / 1e6).toFixed(2)} MB` : ''], ['格式', String(info.format || info.suffix || '').toUpperCase()], ['码率', info.bitRate > 0 ? `${Math.round(info.bitRate)} kbps` : ''],
      ]
      if (libraryTrack) details.push(['声道', info.channels])
      body.replaceChildren(rows([['标题', info.title], ['专辑', info.album], ['歌手', info.artist], ['流派', info.genre], ['年份', info.date || info.year], ['时长', info.duration > 0 ? fmtTime(info.duration) : '']]), rows(details))
      if (libraryTrack) body.append(rows([['曲库路径', info.navidromePath || pathStatus]]))
    }
    render(fallback, '正在读取…')
    if (!dialog.open) dialog.showModal()
    if (!libraryTrack) return
    const request = new AbortController()
    infoScope = request
    const active = () => dialog.open && infoScope === request
    void fetchJSON(`/api/v1/navidrome/songs/${encodeURIComponent(item.id)}`, { cache: 'no-store', signal: request.signal }).then(result => {
      if (active()) render({ ...fallback, ...result }, 'Navidrome 未返回文件路径')
    }, () => { if (active()) render(fallback, '读取 Navidrome 歌曲信息失败') })
  }
  function candidateImage(value) {
    if (typeof value !== 'string' || !/^https?:\/\//i.test(value) || /[\s\\]/u.test(value)) return ''
    try {
      const url = new URL(value)
      if (url.username || url.password || url.port || !/^(?:(?:p\d+(?:-[a-z0-9-]+)?|s\d+)\.music\.126\.net|y\.gtimg\.cn|img\d*\.kuwo\.cn|imge?\.kugou\.com|imgessl\.kugou\.com|d\.musicapp\.migu\.cn)$/i.test(url.hostname)) return ''
      url.protocol = 'https:'; url.hash = ''; return url.href
    } catch { return '' }
  }
  function picture(url, label) {
    const box = el('span', '♪', 'work-art')
    if (url) {
      const image = el('img'); image.alt = label || ''; image.referrerPolicy = 'no-referrer'
      image.onerror = () => image.remove(); image.src = url; box.append(image)
    }
    return box
  }
  function requestClose() {
    if (working || (dirty() && !confirm('还有未保存的修改，确定返回吗？'))) return
    workScope?.abort(); workspace.close()
  }
  function shiftLyrics(lyrics, milliseconds) {
    // Shift LRC line timestamps and enhanced-LRC word timestamps, not metadata headers.
    return lyrics.replace(/(\[|<)(\d{1,5}):([0-5]\d)(?:[.:](\d{1,3}))?(\]|>)/g, (original, open, min, sec, fraction = '', close) => {
      if ((open === '[' && close !== ']') || (open === '<' && close !== '>')) return original
      const time = Math.max(0, (+min * 60 + +sec) * 1000 + Number(fraction.padEnd(3, '0')) + milliseconds)
      return `${open}${String(Math.floor(time / 60000)).padStart(2, '0')}:${String(Math.floor(time / 1000) % 60).padStart(2, '0')}.${String(time % 1000).padStart(3, '0')}${close}`
    })
  }
  async function openWorkspace(item = selected()) {
    if (workspace.open) return
    if (item?.kind !== 'nav') return toast('只有曲库里的歌曲可以刮削')
    const path = trackPath(item), fallback = describe(item)
    const scope = new AbortController(); workScope = scope
    const active = () => workspace.open && workScope === scope && !scope.signal.aborted
    working = false; dirty = () => false
    $('#track-workspace-title').textContent = fallback.title || '未命名'
    right.replaceChildren(el('p', '读取原文件后可搜索候选。', 'work-notice'))
    left.replaceChildren(el('p', '正在读取本地歌曲标签…', 'work-notice'))
    workspace.showModal()
    try {
      const info = await fetchJSON(path, { cache: 'no-store', signal: scope.signal })
      if (active()) renderWorkspace(path, fallback, info, scope, active)
    } catch (e) {
      if (!active()) return
      left.replaceChildren(el('p', `无法读取本地文件：${e.message}`, 'work-notice'))
      if (typeof e.cause?.localAttemptPath === 'string') left.append(rows([['尝试读取的本地文件', e.cause.localAttemptPath]]))
      left.append(button('重试', () => { scope.abort(); workspace.close(); void openWorkspace(item) }))
    }
  }
  function renderWorkspace(path, fallback, info, scope, active) {
    let cover = null
    const originalCover = () => info.hasArtwork && info.capabilities?.cover?.read !== false ? `${path}/cover?v=${encodeURIComponent(info.fingerprint)}` : ''
    const inputs = new Map()
    const writable = new Set(info.editable ? info.capabilities?.writableFields || legacy : [])
    const readable = new Set(info.capabilities?.readableFields || legacy)
    const allowCover = info.editable && info.capabilities?.cover?.write !== false
    const status = el('p', info.editable ? '候选只更新草稿，点击保存才会写回文件。' : '当前文件只读。', 'work-notice'); status.setAttribute('role', 'status')
    const art = el('div', null, 'work-current-art')
    const form = el('form', null, 'work-form')
    const footer = el('footer', null, 'work-footer')
    const save = el('button', '保存', 'work-save'); save.type = 'submit'; save.disabled = !info.editable
    const setSelecting = value => { save.disabled = working || value || !info.editable }
    const resetCover = button('撤销封面替换', () => { if (!working) { cover = null; renderCover() } })
    const renderCover = () => {
      const url = cover ? `data:${cover.mimeType};base64,${cover.base64}` : originalCover()
      art.replaceChildren(picture(url, cover ? '待替换封面' : '文件内嵌封面'), el('div', cover ? '待替换封面' : info.hasArtwork ? '文件内嵌封面' : '无内嵌封面'))
      if (cover) art.append(resetCover)
    }
    renderCover()
    const fileInfo = rows([['文件名', info.fileName || info.path?.split(/[\\/]/).at(-1)], ['本地路径', info.localDisplayPath]])
    const stats = [String(info.format || '').toUpperCase(), info.duration > 0 && fmtTime(info.duration), info.size > 0 && `${(info.size / 1e6).toFixed(2)} MB`, info.bitRate > 0 && `${Math.round(info.bitRate)} kbps`, info.sampleRate > 0 && `${info.sampleRate / 1000} kHz`, info.bitDepth > 0 && `${info.bitDepth} bit`, info.channels > 0 && `${info.channels} 声道`].filter(Boolean)
    form.append(art, fileInfo)
    if (stats.length) form.append(el('p', stats.join(' · '), 'work-notice'))
    for (const [title, entries] of groups) {
      const section = el('section', null, 'work-fields')
      const visible = entries.filter(([key]) => readable.has(key) || writable.has(key))
      if (!visible.length) continue
      section.append(el('h3', title))
      if (visible.some(([key]) => key === 'lyrics')) {
        section.append(el('p', '这里显示音频文件的内嵌标签。Navidrome 播放时还可能使用同目录的 .lrc；不会自动填入或写回。', 'work-notice'))
      }
      for (const [key, label] of visible) {
        const row = el('label', null, 'work-field')
        const input = el(key === 'lyrics' ? 'textarea' : 'input')
        input.value = info[key] ?? ''; input.readOnly = !writable.has(key); input.dataset.tag = key
        if (key === 'lyrics') input.rows = 8
        inputs.set(key, input); row.append(el('span', label), input); section.append(row)
        if (key === 'lyrics' && writable.has(key)) {
          const amount = el('input'); amount.type = 'number'; amount.min = '1'; amount.max = '600000'; amount.value = '500'; amount.setAttribute('aria-label', '歌词偏移毫秒')
          const shift = direction => {
            if (working || !amount.value || !amount.checkValidity()) return
            const updated = shiftLyrics(input.value, Math.round(+amount.value) * direction)
            if (updated === input.value) { status.textContent = '没有可移动的时间戳，或时间戳已到 0。'; return }
            input.value = updated
            status.textContent = `歌词已${direction < 0 ? '提前' : '延后'} ${amount.value} ms（未保存）。`
          }
          const controls = el('div', null, 'work-offset')
          controls.append(button('− 提前', () => shift(-1)), amount, el('span', 'ms'), button('+ 延后', () => shift(1))); section.append(controls)
        }
      }
      form.append(section)
    }
    footer.append(status, save); form.append(footer)
    left.replaceChildren(form)
    const changed = () => Object.fromEntries([...inputs].filter(([key, input]) => writable.has(key) && input.value !== String(info[key] ?? '')).map(([key, input]) => [key, input.value]))
    dirty = () => Boolean(cover || Object.keys(changed()).length)
    const setField = (key, value) => {
      if (working || !writable.has(key) || !inputs.has(key) || value == null || !String(value).trim()) return false
      inputs.get(key).value = String(value); return true
    }
    form.onsubmit = async event => {
      event.preventDefault()
      if (working || save.disabled) return
      const tags = changed()
      if (!cover && !Object.keys(tags).length) { status.textContent = '没有需要保存的修改。'; return }
      working = true; save.disabled = true
      for (const input of inputs.values()) input.disabled = true
      status.textContent = '正在安全写回原文件…'
      try {
        const updated = await fetchJSON(`${path}/metadata`, {
          method: 'PATCH', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ fingerprint: info.fingerprint, tags, ...(cover ? { cover } : {}) }),
        })
        if (!active()) return
        libPlCache = null
        // A verification read uses the server index, but still checks the file currently at the mapped path.
        const confirmed = await fetchJSON(path, { cache: 'no-store', signal: scope.signal }).catch(() => null)
        if (!active()) return
        if (!confirmed?.fingerprint || confirmed.fingerprint !== updated.fingerprint
          || Object.keys(tags).some(key => String(confirmed[key] ?? '') !== String(updated[key] ?? ''))
          || (cover && (updated.artworkWritten !== true || !confirmed.hasArtwork))) {
          status.textContent = '保存请求已返回，但重新读取未能确认。请返回后重新读取文件。'
          return
        }
        Object.assign(info, confirmed)
        cover = null; renderCover()
        for (const [key, input] of inputs) input.value = info[key] ?? ''
        $('#track-workspace-title').textContent = info.title || fallback.title || '未命名'
        status.textContent = '已验证并写回文件。曲库将在后台更新。'
      } catch (e) { if (active()) status.textContent = e.message }
      finally { working = false; save.disabled = false; for (const input of inputs.values()) input.disabled = false }
    }
    renderCandidates(fallback, info, scope, active, { writable, allowCover, setField, setSelecting, setCover: next => { cover = next; renderCover() }, status })
  }
  function renderCandidates(fallback, info, scope, active, draft) {
    const search = el('form', null, 'track-search work-search')
    const keyword = el('input'); keyword.type = 'search'; keyword.maxLength = 150; keyword.setAttribute('aria-label', '候选关键词')
    keyword.value = `${info.title || fallback.title || ''} ${info.artist || fallback.artist || ''}`.trim().slice(0, 150)
    const submit = el('button', '搜索', 'back-btn'); submit.type = 'submit'
    const status = el('p', '按歌名或歌手搜索。', 'work-notice'); status.setAttribute('role', 'status')
    const list = el('div', null, 'work-candidate-list')
    search.append(keyword, submit); right.replaceChildren(search, status, list)
    let applying = false
    const post = (url, payload) => fetchJSON(url, {
      method: 'POST', signal: AbortSignal.any([scope.signal, AbortSignal.timeout(10_000)]), headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
    })
    search.onsubmit = async event => {
      event.preventDefault()
      const q = keyword.value.trim()
      if (!q || submit.disabled || applying) return
      submit.disabled = true; list.replaceChildren(); status.textContent = '正在搜索…'
      try {
        const data = await fetchJSON(`/api/v1/search/candidates?${new URLSearchParams({ keyword: q })}`, { signal: scope.signal })
        if (!active()) return
        const entries = (data.results || []).flatMap(p => p.ok ? (p.list || []).map(song => [p.platform, song]) : []).slice(0, 20)
        status.textContent = entries.length ? '左箭头采纳整条候选；点击其他字段、封面或歌词，只替换对应内容。' : '没有找到候选歌曲。'
        for (const [platform, song] of entries) {
          const values = new Map([['title', song.name], ['artist', song.singer], ['album', song.albumName || song.album]])
          for (const key of ['albumArtist', 'date', 'genre', 'trackNumber', 'trackTotal', 'discNumber', 'discTotal', 'composer', 'lyricist', 'language', 'isrc', 'bpm', 'compilation', 'publisher', 'copyright', 'comment']) values.set(key, song[key])
          const applicable = key => draft.writable.has(key) && values.get(key) != null && String(values.get(key)).trim() !== ''
          const url = candidateImage(song.img)
          let lyricRequest, coverRequest
          const lyricsFor = () => lyricRequest ??= song.candidateId ? post('/api/v1/search/candidates/lyrics', { candidateId: song.candidateId }).then(value => value.lyrics).catch(() => null) : Promise.resolve(null)
          const coverFor = () => coverRequest ??= post('/api/v1/track-artwork/prepare', { url }).then(value => value.mimeType === 'image/jpeg' && typeof value.base64 === 'string' && value.base64 ? value : null).catch(() => null)
          const use = async (key, control) => {
            if (working || applying) return
            if (key !== 'all' && key !== 'cover' && key !== 'lyrics') {
              if (draft.setField(key, values.get(key))) draft.status.textContent = `已采纳${fields.get(key)}（未保存）。`
              return
            }
            applying = true; control.disabled = true; draft.setSelecting(true)
            const wantCover = (key === 'all' || key === 'cover') && url && draft.allowCover
            const wantLyrics = (key === 'all' || key === 'lyrics') && song.candidateId && draft.writable.has('lyrics')
            status.textContent = '正在读取所选候选内容…'
            try {
              const [cover, lyrics] = await Promise.all([wantCover ? coverFor() : null, wantLyrics ? lyricsFor() : null])
              if (!active() || !control.isConnected || working) return
              let count = 0
              if (key === 'all') for (const [field, value] of values) if (draft.setField(field, value)) count++
              if (cover) { draft.setCover(cover); count++ }
              if (lyrics && draft.setField('lyrics', lyrics)) count++
              const missing = [wantCover && !cover ? '封面' : '', wantLyrics && !lyrics ? '歌词' : ''].filter(Boolean)
              const note = count ? `已采纳 ${count} 项（未保存）${missing.length ? `；未获取到${missing.join('、')}` : ''}。` : '没有可采纳的内容，原值未更改。'
              draft.status.textContent = note; status.textContent = note
            } finally { applying = false; control.disabled = false; draft.setSelecting(false) }
          }
          const action = (key, text, description, enabled = true, className = 'work-cell') => {
            const control = button(text, () => void use(key, control), className)
            control.disabled = !enabled; control.title = description; control.setAttribute('aria-label', description)
            return control
          }
          const card = el('article', null, 'work-candidate')
          const all = action('all', '←', '采纳此候选的全部可用信息', [...values.keys()].some(applicable) || draft.allowCover && !!url || draft.writable.has('lyrics') && !!song.candidateId, 'work-apply-all')
          const image = action('cover', '', '仅替换封面', !!url && draft.allowCover, 'work-image-action'); image.append(picture(url))
          const summary = el('div', null, 'work-candidate-name')
          summary.append(action('title', song.name || '未命名', `仅替换标题：${song.name || '无'}`, applicable('title')), action('artist', song.singer || '未知歌手', `仅替换歌手：${song.singer || '无'}`, applicable('artist')), el('small', PLATFORM_NAME[platform] || platform))
          const album = action('album', values.get('album') || '—', `仅替换专辑：${values.get('album') || '无'}`, applicable('album'))
          const numbers = el('div', null, 'work-candidate-numbers')
          for (const [key, label] of [['trackNumber', '曲'], ['discNumber', '碟']]) numbers.append(action(key, `${label} ${values.get(key) ?? '—'}`, `仅替换${fields.get(key)}`, applicable(key)))
          const year = action('date', String(song.date || '—').slice(0, 4), `仅替换发行日期：${song.date || '无'}`, applicable('date'))
          const lyrics = action('lyrics', '歌词', '仅替换歌词', !!song.candidateId && draft.writable.has('lyrics'), 'back-btn work-lyric-action')
          card.append(all, image, summary, album, numbers, year, lyrics)
          const extras = el('div', null, 'work-candidate-extras')
          for (const [key, value] of values) if (!['title', 'artist', 'album', 'trackNumber', 'discNumber', 'date'].includes(key) && applicable(key)) extras.append(action(key, `${fields.get(key)}：${value}`, `仅替换${fields.get(key)}`))
          if (extras.childElementCount) card.append(extras)
          list.append(card)
        }
      } catch (e) { if (active()) status.textContent = `搜索失败：${e.message}` }
      finally { submit.disabled = false }
    }
    if (keyword.value) search.requestSubmit()
  }
  $('#gp-track-info').onclick = () => openInfo()
  $('#gp-track-scrape').onclick = () => void openWorkspace()
  $('#track-info-close').onclick = () => dialog.close()
  dialog.addEventListener('close', () => { if (!dialog.open) { infoScope?.abort(); infoScope = undefined; body.replaceChildren() } })
  $('#track-workspace-close').onclick = requestClose
  workspace.addEventListener('cancel', e => { e.preventDefault(); requestClose() })
  window.openLibraryTrackInfo = song => openInfo({ kind: 'nav', id: song.id, song })
  window.openLibraryTrackScraper = song => void openWorkspace({ kind: 'nav', id: song.id, song })
})()
