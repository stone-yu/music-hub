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
    $('#speaker-note').textContent = text
  }
  const api = '/api/v1/xiaoai'
  let pending,
    lifetime,
    selection = 0,
    paired = false,
    savedBase = ''
  function post(path, body = {}, signal) {
    return fetchJSON(api + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-MusicHub-Speaker': '1' },
      body: JSON.stringify(body),
      signal,
    })
  }
  function showLink(linked) {
    paired = linked
    $('#speaker-unlink').hidden = $('#speaker-devices').hidden = !linked
    pair.textContent = linked ? '重新扫码' : '扫码连接小米账号'
    image.hidden = true
    settings.open = !linked || !savedBase
    if (!linked) {
      device.replaceChildren()
      note('请先扫码连接米家账号。')
    }
  }
  async function refresh() {
    const curr = ++selection
    device.replaceChildren()
    controls.hidden = true
    note('正在读取音箱…')
    const { devices } = await fetchJSON(api + '/devices', { signal: lifetime.signal })
    if (curr !== selection) return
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
    selection++
    try {
      localStorage.setItem('hub-speaker', device.value)
    } catch {}
    volume.disabled = true
    level.textContent = '—'
    run(() => control('status'))
  }
  async function run(fn) {
    const signal = lifetime.signal
    try {
      await fn()
    } catch (e) {
      if (!signal.aborted) note(e.message)
    }
  }
  function openSpeaker(song) {
    lifetime = new AbortController()
    const signal = lifetime.signal
    pending = song
    controls.hidden = true
    $('#speaker-devices').hidden = true
    $('#speaker-pending').hidden = !song
    $('#speaker-pending strong').textContent = song?.label || ''
    if (song) {
      dialog.append(panel)
      dialog.showModal()
    } else $('#speaker-page').append(panel)
    note('正在读取配置…')
    run(async () => {
      const state = await fetchJSON(api, { signal })
      if (signal.aborted) return
      savedBase = state.base
      base.value =
        savedBase || (!['localhost', '127.0.0.1', '[::1]'].includes(location.hostname) ? location.origin : '')
      showLink(state.linked)
      if (paired) await refresh()
    })
  }
  const dialog = $('#speaker-dialog')
  $('#speaker-close').onclick = () => dialog.close()
  function leaveSpeaker() {
    selection++
    lifetime?.abort()
    image.hidden = true
    pair.disabled = false
  }
  dialog.onclose = () => { if (dialog.contains(panel)) leaveSpeaker() }
  window.syncSpeakerPage = (active) => {
    if (dialog.open) dialog.close()
    leaveSpeaker()
    if (active) openSpeaker(null)
  }
  if ($('#view-xiaoai').classList.contains('active')) openSpeaker(null)
  $('#speaker-search').onclick = () => {
    openSection('home', 0)
    input.focus()
  }
  $('#speaker-refresh').onclick = () => run(refresh)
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
      selection++
      showLink(false)
    })
  async function control(action, extra = {}) {
    const curr = ++selection
    const response = await post('/control', { device: device.value, action, ...extra })
    if (curr !== selection) return
    if (action === 'status') {
      const text = ['已停止', '播放中', '已暂停', '空闲'][response.status] || '未知状态'
      note(
        text +
          (!savedBase
            ? ' · 推送前请先保存取歌地址'
            : response.fetched === true
              ? ' · 已收到音箱取流请求'
              : response.fetched === false
                ? ' · 尚未取流，请检查地址和推流方式'
                : ''),
      )
      if (Number.isInteger(response.volume)) {
        volume.value = response.volume
        level.textContent = response.volume
        volume.disabled = false
      }
    } else {
      note(action === 'push' ? '已发送，等待音箱取流…' : '指令已发送')
      setTimeout(
        () => {
          if (curr === selection && !lifetime.signal.aborted) run(() => control('status'))
        },
        action === 'push' ? 2500 : 650,
      )
    }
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
    level.textContent = volume.value
  }
  volume.onchange = () => run(() => control('volume', { volume: Number(volume.value) }))
})()
