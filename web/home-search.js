// Home search stays independent of the network download selection and local player queue.
;(() => {
  const input = $('#library-entry-keyword'),
    results = $('#hub-results'),
    filter = $('#hub-platform')
  const nav = $('#hub-nav'),
    net = $('#hub-net')
  let search,
    network = []
  function el(tag, text, cls) {
    const node = document.createElement(tag)
    if (text != null) node.textContent = text
    if (cls) node.className = cls
    return node
  }
  function message(target, text) {
    target.replaceChildren(el('p', text, 'hub-message'))
  }
  function row(song, platform, ref) {
    const entry = el('div', null, 'hub-track')
    const name = platform ? song.name : song.title
    const artist = platform ? song.singer : song.artist
    const label = [name, artist].filter(Boolean).join(' · ')
    const play = el('button', null, 'hub-local')
    play.setAttribute('aria-label', `在本机播放 ${label}`)
    play.title = `本机播放 · ${label}`
    play.onclick = () => (platform ? previewSong(platform, song, label) : playLibSong(song))
    const cover = el('span', '♪', 'hub-art')
    const src = platform ? song.img : song.coverArt && `/api/v1/navidrome/cover/${encodeURIComponent(song.coverArt)}`
    if (src && (!platform || /^https?:\/\//i.test(src))) {
      const img = new Image()
      img.loading = 'lazy'
      img.alt = ''
      img.referrerPolicy = 'no-referrer'
      img.onerror = () => img.remove()
      img.src = src
      cover.append(img)
    }
    const copy = el('span', null, 'hub-copy')
    copy.append(
      el('strong', name),
      el('small', [artist, platform ? song.albumName : song.album].filter(Boolean).join(' · ')),
    )
    play.append(cover, copy)
    const send = el('button', '推送', 'hub-push')
    send.setAttribute('aria-label', `推送 ${label} 到小爱音箱`)
    const source = platform ? PLATFORM_NAME[platform] || platform : (song.suffix || '').toUpperCase()
    send.onclick = () =>
      openSpeaker({ label: `${label} · ${source || '个人曲库'}`, track: platform ? { ref } : { navId: song.id } })
    entry.append(play, el('small', source, 'hub-source'), send)
    return entry
  }
  function renderNetwork() {
    const groups = network.filter((g) => !filter.value || g.platform === filter.value)
    const failed = groups.filter((g) => !g.ok).map((g) => PLATFORM_NAME[g.platform])
    const list = []
    // Interleave by rank, keeping each exact platform version selectable.
    for (let i = 0; i < 20; i++)
      for (const group of groups) {
        const hit = group.list[i]
        if (hit) list.push({ ...hit, platform: group.platform })
      }
    $('#hub-net-count').textContent = `${list.length} 首`
    net.replaceChildren()
    if (failed.length) net.append(el('p', `${failed.join('、')} 暂时不可用`, 'hub-message'))
    if (!list.length && !failed.length) message(net, '网络曲库没有找到匹配的歌曲')
    let offset = 0
    const more = el('button', '显示更多', 'hub-more')
    function next() {
      more.remove()
      for (const hit of list.slice(offset, offset + 10)) net.append(row(hit.song, hit.platform, hit.ref))
      offset += 10
      if (offset < list.length) net.append(more)
    }
    more.onclick = next
    next()
  }
  filter.onchange = renderNetwork
  let searchAt
  window.searchMusicHub = (query) => {
    searchAt = Date.now()
    search?.abort()
    search = new AbortController()
    const { signal } = search
    const keyword = encodeURIComponent(query)
    $('#home-recommend').hidden = true
    results.hidden = $('#hub-back').hidden = false
    $('#hub-query').textContent = `“${query}”`
    filter.replaceChildren(new Option('全部平台', ''))
    filter.disabled = true
    $('#hub-nav-count').textContent = $('#hub-net-count').textContent = ''
    message(nav, '正在搜索个人曲库…')
    message(net, '正在搜索网络曲库…')
    async function personal(page) {
      try {
        const data = await fetchJSON(`/api/v1/navidrome/songs?keyword=${keyword}&pageSize=10&page=${page}`, {
          signal,
        })
        if (signal.aborted) return
        nav.querySelector('.hub-more')?.remove()
        if (page === 1) nav.replaceChildren()
        $('#hub-nav-count').textContent = `${data.total} 首`
        if (!data.total) message(nav, data.loading ? '曲库正在同步，请稍后重试' : '个人曲库没有找到匹配的歌曲')
        for (const song of data.songs) nav.append(row(song))
        if (page < data.totalPages) {
          const more = el('button', '显示更多', 'hub-more')
          more.onclick = () => {
            more.disabled = true
            personal(page + 1)
          }
          nav.append(more)
        }
      } catch (e) {
        if (signal.aborted) return
        if (page === 1) message(nav, `个人曲库加载失败：${e.message}`)
        else {
          nav.querySelector('.hub-more').disabled = false
          toast('加载失败，请重试')
        }
      }
    }
    personal(1)
    fetchJSON(`/api/v1/home/network?keyword=${keyword}`, { signal })
      .then((data) => {
        if (signal.aborted) return
        network = data.results
        for (const group of network)
          filter.add(new Option(PLATFORM_NAME[group.platform] || group.platform, group.platform))
        filter.disabled = false
        renderNetwork()
      })
      .catch((e) => {
        if (!signal.aborted) message(net, `网络曲库加载失败：${e.message}`)
      })
  }
  function reset() {
    search?.abort()
    results.hidden = $('#hub-back').hidden = true
    $('#home-recommend').hidden = false
    $('#hub-query').textContent = ''
    input.value = ''
  }
  $('#hub-back').onclick = () => {
    reset()
    input.focus()
  }
  input.addEventListener('input', () => {
    if (!input.value) reset()
  })

  const panel = $('#speaker-panel'),
    device = $('#speaker-device'),
    settings = $('#speaker-settings')
  const controls = $('#speaker-controls'),
    volume = $('#speaker-volume'),
    level = $('#speaker-level')
  const base = $('#speaker-base'),
    image = $('#speaker-qr'),
    pair = $('#speaker-pair'),
    send = $('#speaker-send')
  const note = (text) => {
    delete $('#speaker-note').dataset.status
    $('#speaker-note').textContent = text
  }
  const api = '/api/v1/xiaoai'
  const bar = $('#speaker-bar'),
    dialog = $('#speaker-dialog')
  const text = $('#speaker-text'),
    textSend = $('#speaker-text-send'),
    textHelp = $('#speaker-text-help')
  const check = panel.querySelector('[data-op="status"]'),
    recheck = $('#speaker-bar-refresh')
  const textHint = '小爱会执行这条指令，不是朗读文字。'
  const recent = $('#speaker-recent'), answers = $('#speaker-answers'), reload = $('#speaker-recent-refresh')
  const takeover = $('#speaker-takeover'), enabled = $('#speaker-takeover-enabled'), priority = $('#speaker-priority')
  const save = $('#speaker-takeover-save'), takeoverStatus = $('#speaker-takeover-status')
  const saving = new Set()
  let conversationRequest
  let devices = [],
    refreshTimer,
    statusRequest,
    errors = 0,
    busy = false,
    initialized = false,
    loading
  let pending,
    lifetime,
    selection = 0,
    paired = false,
    relink = false,
    savedBase = ''
  function post(path, body = {}, signal) {
    return fetchJSON(api + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-MusicHub-Speaker': '1' },
      body: JSON.stringify(body),
      signal,
    })
  }
  function showLink(linked, reauthRequired = false) {
    relink = linked && reauthRequired
    paired = linked && !reauthRequired
    $('#speaker-unlink').hidden = !linked
    $('#speaker-devices').hidden = !paired
    pair.textContent = linked ? '重新扫码' : '扫码连接小米账号'
    image.hidden = true
    settings.open = !paired || !savedBase
    if (!paired) {
      clearConversation()
      stopStatus()
      devices = []
      bar.hidden = true
      device.replaceChildren()
      note(reauthRequired ? '小米授权已失效，请重新扫码连接。' : '请先扫码连接米家账号。')
    }
  }
  function stopStatus() {
    ++selection
    busy = false
    clearTimeout(refreshTimer)
    statusRequest?.abort()
    statusRequest = null
    check.disabled = recheck.disabled = false
  }
  async function refresh() {
    clearConversation()
    stopStatus()
    const curr = selection
    bar.hidden = true
    devices = []
    device.replaceChildren()
    controls.hidden = true
    note('正在读取音箱…')
    const data = await fetchJSON(api + '/devices')
    if (curr !== selection) return
    devices = data.devices
    for (const d of devices)
      device.add(
        new Option([d.name, d.hardware, d.presence === 'offline' ? '离线' : ''].filter(Boolean).join(' · '), d.id),
      )
    if (!devices.length) {
      settings.open = true
      note('未找到音箱，请确认米家账号和设备绑定。')
      return
    }
    try {
      device.value = localStorage.getItem('hub-speaker') || ''
    } catch {}
    if (!device.value) device.selectedIndex = 0
    controls.hidden = false
    choose()
  }
  function choose() {
    stopStatus()
    clearConversation()
    const chosen = devices.find((d) => d.id === device.value)
    if (!chosen) return
    showTakeover(chosen)
    errors = 0
    busy = false
    try {
      localStorage.setItem('hub-speaker', device.value)
    } catch {}
    text.value = ''
    text.disabled = textSend.disabled = !chosen.textReady
    textHelp.textContent = chosen.textReady
      ? textHint
      : chosen.textIssue || '此设备暂不能发送指令，请在下方重新扫码授权。'
    $('#speaker-bar-device').textContent = chosen.name
    bar.hidden = false
    renderStatus(null, '查询中…')
    queryStatus(true)
  }
  function clearConversation() {
    conversationRequest?.abort()
    recent.open = false
    answers.replaceChildren()
    reload.disabled = false
  }
  async function loadConversation() {
    if (!recent.open || !device.value) return
    conversationRequest?.abort()
    const req = (conversationRequest = new AbortController())
    reload.disabled = true
    answers.textContent = '正在读取最近问答…'
    try {
      const { rows } = await post('/conversations', { device: device.value }, req.signal)
      if (req.signal.aborted || !recent.open) return
      answers.replaceChildren()
      if (!rows.length) answers.textContent = '暂无可读取的对话。'
      for (const row of rows.slice(0, 5)) {
        const item = el('article', '')
        item.append(el('small', row.time ? new Date(row.time).toLocaleString() : '时间未知'))
        item.append(el('p', `你：${row.query || '未返回识别文字'}`))
        item.append(el('p', `小爱：${row.replies.join('\n') || '未返回文字回复'}`))
        answers.append(item)
      }
    } catch (e) {
      if (!req.signal.aborted) answers.textContent = e.message
    } finally {
      if (!req.signal.aborted) reload.disabled = false
    }
  }
  recent.ontoggle = () => recent.open ? loadConversation() : clearConversation()
  reload.onclick = loadConversation
  function showTakeover(chosen) {
    const config = chosen.takeover
    enabled.checked = config?.enabled === true
    priority.value = config?.priority === 'network' ? 'network' : 'local'
    const waiting = saving.has(chosen.id)
    enabled.disabled = priority.disabled = save.disabled = waiting
    takeoverStatus.removeAttribute('data-error')
    takeoverStatus.textContent = waiting ? '正在保存…' : config?.status || (enabled.checked ? '已开启' : '未开启')
  }
  takeover.onsubmit = async (event) => {
    event.preventDefault()
    const chosen = devices.find(d => d.id === device.value)
    if (!chosen || saving.has(chosen.id)) return
    const payload = { device:chosen.id, enabled:enabled.checked, priority:priority.value }
    saving.add(chosen.id)
    enabled.disabled = priority.disabled = save.disabled = true
    takeoverStatus.removeAttribute('data-error')
    takeoverStatus.textContent = '正在保存…'
    let failure
    try {
      chosen.takeover = await post('/takeover', payload)
    } catch (e) {
      failure = e.message || '请稍后重试'
    } finally {
      saving.delete(chosen.id)
      const current = devices.find(d => d.id === device.value)
      if (current?.id === chosen.id) {
        showTakeover(current)
        if (failure) {
          takeoverStatus.setAttribute('data-error', '')
          takeoverStatus.textContent = `保存失败：${failure}。已恢复原设置。`
        }
      }
    }
  }
  function formatTime(ms) {
    if (!Number.isFinite(ms) || ms < 0) return '--:--'
    const seconds = Math.floor(ms / 1000)
    return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
  }
  function renderStatus(data, state) {
    const track = data?.title
      ? [data.title, data.artist].filter(Boolean).join(' · ')
      : data?.pushedTitle
        ? `最近推送：${data.pushedTitle}`
        : data
          ? '未上报曲名'
          : '小爱音箱'
    const time = `${formatTime(data?.position)} / ${formatTime(data?.duration || null)}`
    const hasVolume = Number.isInteger(data?.volume) && data.volume >= 0 && data.volume <= 100
    for (const part of ['speaker-', 'speaker-bar-']) {
      $(`#${part}state`).textContent = state
      $(`#${part}track`).textContent = track
      $(`#${part}time`).textContent = time
    }
    const progress = $('#speaker-progress')
    progress.max = data?.duration > 0 ? data.duration : 1
    progress.value = data?.duration > 0 ? Math.max(0, data.position || 0) : 0
    const volumeText = hasVolume ? `${data.volume}%` : '—'
    $('#speaker-bar-open').title = `${$('#speaker-bar-device').textContent} · ${state}\n${track}\n${time} · 音量 ${volumeText}\n打开小爱遥控器`
    $('#speaker-bar-volume').textContent = `音量 ${volumeText}`
    if (!volume.matches(':active')) {
      level.textContent = volumeText
      volume.disabled = !hasVolume
      volume.value = hasVolume ? data.volume : 0
    }
    $('#speaker-updated').textContent = data
      ? `设备反馈 · ${new Date().toLocaleTimeString()}${!hasVolume ? ' · 未上报音量' : ''}`
      : ''
  }
  function scheduleStatus(delay, manual = false) {
    clearTimeout(refreshTimer)
    if (!bar.hidden && !document.hidden && !busy) refreshTimer = setTimeout(() => queryStatus(manual), delay)
  }
  async function queryStatus(manual = false) {
    if (bar.hidden || busy || statusRequest || document.hidden) return
    clearTimeout(refreshTimer)
    const request = (statusRequest = new AbortController())
    check.disabled = recheck.disabled = true
    if (manual && !pair.disabled) note('正在查询音箱状态…')
    let delay = 30000
    try {
      const data = await post('/control', { device: device.value, action: 'status' }, request.signal)
      if (request.signal.aborted) return
      const state = Number.isInteger(data.status)
        ? ['已停止', '播放中', '已暂停', '空闲'][data.status] || `设备状态 ${data.status}`
        : ''
      if (!state) throw new Error('设备未返回有效的播放状态')
      const chosen = devices.find((d) => d.id === device.value)
      if (chosen && data.takeover && !saving.has(chosen.id) && !takeoverStatus.hasAttribute('data-error')) {
        const previous = chosen.takeover
        const dirty = enabled.checked !== !!previous?.enabled || priority.value !== (previous?.priority || 'local')
        chosen.takeover = data.takeover
        if (!dirty) showTakeover(chosen)
        else takeoverStatus.textContent = `${data.takeover.status} · 有未保存的设置`
      }
      const fetched =
        data.fetched === true
          ? ' · 已收到音箱取流请求'
          : data.fetched === false
            ? ' · 尚未取流，请检查地址和推流方式'
            : ''
      if (!pair.disabled && (manual || errors || $('#speaker-note').dataset.status)) {
        note(`${state}${fetched}${!savedBase ? ' · 推送前请先保存取歌地址' : ''}`)
        $('#speaker-note').dataset.status = '1'
      }
      errors = 0
      renderStatus(data, state)
      delay = data.status === 1 ? 6000 : 30000
    } catch (e) {
      if (request.signal.aborted) return
      errors++
      renderStatus(null, '查询失败')
      $('#speaker-updated').textContent = `${e.message} · ${errors >= 3 ? '已暂停刷新，请手动重试' : '稍后自动重试'}`
      if (!pair.disabled) note(`查询失败：${e.message}`)
    } finally {
      if (statusRequest === request) {
        statusRequest = null
        check.disabled = recheck.disabled = false
        if (errors < 3) scheduleStatus(delay)
      }
    }
  }
  function initialize() {
    if (loading) return loading
    loading = (async () => {
      const res = await fetch(api, { cache: 'no-store' })
      if (!res.ok)
        throw new Error(
          res.status === 403 || res.status === 401 ? '请先使用网页登录并开启鉴权。' : '暂时无法读取音箱配置。',
        )
      const state = await res.json()
      savedBase = state.base
      base.value =
        savedBase || (!['localhost', '127.0.0.1', '[::1]'].includes(location.hostname) ? location.origin : '')
      showLink(state.linked, state.reauthRequired === true)
      if (paired) await refresh()
      initialized = true
    })().finally(() => {
      loading = null
    })
    return loading
  }
  async function run(fn) {
    const signal = lifetime.signal
    try {
      await fn()
    } catch (e) {
      if (!signal.aborted) note(e.message)
    }
  }
  function openSpeaker(song, remote = false) {
    leaveSpeaker()
    lifetime = new AbortController()
    pending = song
    $('#speaker-pending').hidden = !song
    $('#speaker-pending strong').textContent = song?.label || ''
    takeover.hidden = !!song || remote
    $('#speaker-mode-row').hidden = settings.hidden = remote
    if (song || remote) {
      $('#speaker-heading').textContent = remote ? '小爱遥控器' : '推送到小爱音箱'
      dialog.append(panel)
      dialog.showModal()
      dialog.scrollTop = 0
    } else $('#speaker-page').append(panel)
    if (!initialized) {
      note('正在读取配置…')
      run(initialize)
    } else if (!paired) showLink(relink, relink)
    else if (device.value && (remote || errors || $('#speaker-state').textContent === '查询中…')) queryStatus(true)
  }
  $('#speaker-close').onclick = () => dialog.close()
  function leaveSpeaker() {
    clearConversation()
    lifetime?.abort()
    image.hidden = true
    pair.disabled = false
  }
  dialog.onclose = () => {
    if (!dialog.contains(panel) || dialog.open) return
    leaveSpeaker()
    if ($('#view-xiaoai').classList.contains('active')) openSpeaker(null)
  }
  window.syncSpeakerPage = (active) => {
    if (dialog.open) dialog.close()
    leaveSpeaker()
    if (active) openSpeaker(null)
  }
  if ($('#view-xiaoai').classList.contains('active')) openSpeaker(null)
  else initialize().catch(() => {}) // Optional: never show a login or connection error on unrelated pages.
  $('#speaker-bar-open').onclick = () => openSpeaker(null, true)
  recheck.onclick = () => queryStatus(true)
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) clearTimeout(refreshTimer)
    else if (errors < 3) queryStatus()
  })
  $('#speaker-search').onclick = () => {
    openSection('home', 0)
    input.focus()
  }
  $('#speaker-refresh').onclick = () => {
    if (!loading) run(refresh)
  }
  device.onchange = choose
  $('#speaker-address').onsubmit = (e) => {
    e.preventDefault()
    run(async () => {
      const state = await post('/address', { base: base.value.trim() })
      savedBase = base.value = state.base
      note('取歌地址已保存。')
      if (paired && device.value) {
        settings.open = false
        choose()
      }
    })
  }
  pair.onclick = () =>
    run(async () => {
      const signal = lifetime.signal
      pair.disabled = true
      note('正在获取二维码…')
      try {
        const qr = await post('/qr', {}, signal)
        image.src = qr.image
        image.hidden = false
        note('请用米家 App 扫码，并在手机上确认。')
        while (!signal.aborted) {
          const result = await post('/poll', { id: qr.id }, signal)
          if (result.linked) {
            showLink(true)
            await refresh()
            return
          }
          await new Promise((resolve) => setTimeout(resolve, 1200))
        }
      } finally {
        if (!signal.aborted) {
          pair.disabled = false
          image.hidden = true
        }
      }
    })
  $('#speaker-unlink').onclick = () =>
    run(async () => {
      if (!confirm('解除小米账号绑定？现有取歌链接也将失效。')) return
      await post('/unlink')
      showLink(false)
    })
  async function control(action, extra = {}) {
    if (action === 'status') return queryStatus(true)
    if (busy) throw new Error('正在发送上一条指令，请稍后重试')
    stopStatus()
    const curr = selection
    busy = true
    let success = false
    try {
      await post('/control', { device: device.value, action, ...extra })
      if (curr !== selection) return
      success = true
      if (action === 'text') {
        text.value = ''
        textHelp.textContent = '指令已发送，执行结果以音箱反馈为准。'
      }
      note(action === 'push' ? '已发送，等待音箱取流…' : '指令已发送')
    } catch (e) {
      if (curr !== selection) return
      if (action === 'text') textHelp.textContent = `指令发送失败：${e.message}`
      throw e
    } finally {
      if (curr === selection) {
        busy = false
        scheduleStatus(action === 'push' || action === 'text' ? 2500 : 650, success)
      }
    }
  }
  $('#speaker-command').onsubmit = (e) => {
    e.preventDefault()
    const command = text.value.trim()
    if (text.disabled || textSend.disabled) return
    if (!command || command.length > 100) {
      textHelp.textContent = '请输入 1 到 100 字的指令。'
      return
    }
    run(async () => {
      textSend.disabled = text.disabled = true
      textHelp.textContent = '正在发送…'
      const selected = devices.find((d) => d.id === device.value)
      try {
        await control('text', { text: command })
      } finally {
        if (devices.includes(selected) && device.value === selected.id)
          textSend.disabled = text.disabled = !selected.textReady
      }
    })
  }
  send.onclick = () =>
    run(async () => {
      if (!savedBase || base.value.trim() !== savedBase) {
        settings.open = true
        base.focus()
        note('请先保存取歌地址。')
        return
      }
      send.disabled = true
      note('正在准备音频…')
      try {
        await control('push', { ...pending.track, searchAt, mode: $('#speaker-mode').value })
      } finally {
        send.disabled = false
      }
    })
  for (const btn of panel.querySelectorAll('[data-op]')) btn.onclick = () => run(() => control(btn.dataset.op))
  volume.oninput = () => {
    level.textContent = `${volume.value}%`
  }
  volume.onchange = () => run(() => control('volume', { volume: Number(volume.value) }))
})()
