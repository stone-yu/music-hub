;(() => {
  const api = '/api/v1/xiaoai',
    form = $('#sl-filter'),
    list = $('#sl-items'),
    detail = $('#sl-detail'),
    pages = $('#sl-pages')
  const info = $('#sl-info')
  let mode = '',
    selected = '',
    page = 1,
    request = 0,
    detailVersion = 0
  const el = (tag, text, cls) => {
    const n = document.createElement(tag)
    if (text != null) n.textContent = text
    if (cls) n.className = cls
    return n
  }
  const stamp = (ms) => new Date(ms).toLocaleString('zh-CN', { hour12: false })
  const clock = (ms) =>
    ms == null ? '—' : `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}`
  const sourceLabel = ({ source, fetched }) => {
    if (!source || source === '音乐搜索') return '来源未确认'
    if (['待确认', '未取流', '来源未确认'].includes(source)) return source
    if (fetched === false) return '来源未确认'
    const name = Object.hasOwn(PLATFORM_NAME, source) ? PLATFORM_NAME[source] : source
    return fetched === true ? `取流来源：${name}` : `记录来源：${name}`
  }
  const resultLabel = (item) => item.fetched === false && item.result === '已取流' ? '未确认取流' : item.result
  const origin = (item) =>
    [item.kind === 'takeover' ? '语音接管' : '网页推送', sourceLabel(item)]
      .filter(Boolean)
      .join(' · ')
  const song = (item) => [item.title, item.artist].filter(Boolean).join(' · ')
  const progress = (item) => (item.position == null ? '' : ` · ${clock(item.position)} / ${clock(item.duration)}`)
  const post = (path, body = {}) =>
    fetchJSON(api + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-MusicHub-Speaker': '1' },
      body: JSON.stringify(body),
    })
  function select(id, focus = false) {
    selected = id
    const version = ++detailVersion
    for (const button of list.children) button.setAttribute('aria-pressed', String(button.dataset.id === id))
    detail.hidden = false
    detail.textContent = '正在读取播放详情…'
    detail.scrollTop = 0
    fetchJSON(api + '/history/' + encodeURIComponent(id))
      .then((item) => {
        if (version !== detailVersion) return
        const steps = el('ol')
        for (const event of item.events) {
          const li = el('li', null, event.bad ? 'sl-bad' : '')
          li.append(el('time', stamp(event.at)), el('span', event.label))
          steps.append(li)
        }
        const link = el('a', `ID ${item.id}`, 'sl-trace-link')
        link.href = `#/xiaoai/traces/${encodeURIComponent(item.id)}`
        link.title = '打开此播放记录的独立链接'
        detail.replaceChildren(
          el('h3', song(item)),
          el('p', `${item.speaker} · ${origin(item)} · ${resultLabel(item)}${progress(item)}`),
          link,
          steps,
          el('small', '进度为设备最近上报值。音频传输完成不代表播放完毕，设备可能已切换到其他内容。'),
        )
        if (focus && matchMedia('(max-width: 960px)').matches) detail.scrollIntoView({ block: 'start' })
      })
      .catch((e) => {
        if (version === detailVersion) detail.textContent = e.message
      })
  }
  const traceId = () => location.hash.match(/^#\/xiaoai\/traces\/([\w-]{1,128})$/)?.[1]
  async function load() {
    const version = ++request
    detailVersion++
    detail.hidden = true
    detail.replaceChildren()
    list.replaceChildren()
    pages.replaceChildren()
    info.textContent = '正在读取记录…'
    const args = new URLSearchParams(new FormData(form))
    const id = traceId()
    if (id) {
      args.set('q', id)
      select(id)
    }
    args.set('page', page)
    for (const key of ['from', 'to'])
      if (args.get(key)) {
        const day = new Date(args.get(key) + 'T00:00:00')
        if (key === 'to') day.setDate(day.getDate() + 1)
        args.set(key, day.getTime())
      }
    if (args.get('from') && args.get('to') && Number(args.get('from')) >= Number(args.get('to'))) {
      info.textContent = '结束日期不能早于开始日期'
      return
    }
    try {
      const data = await fetchJSON(api + '/history?' + args)
      if (request !== version) return
      page = data.page
      form.elements.device.replaceChildren(
        new Option('全部音箱', ''),
        ...data.devices.map((d) => new Option(d.speaker, d.device, false, d.device === args.get('device'))),
      )
      if (data.unlinked) {
        info.textContent = '请先在「设备与播放」中连接小米账号。'
        return
      }
      info.textContent = data.total
        ? `共 ${data.total} 条 · 仅含 MusicHub 推送和接管尝试（含失败） · 保留 90 天`
        : id
          ? '未找到对应记录，可能已过期或被清空。'
          : '没有符合条件的播放记录。此处仅显示 MusicHub 的网页推送和语音接管尝试，包含失败记录。'
      for (const item of data.rows) {
        const button = el('button', null, 'sl-item')
        button.dataset.id = item.id
        const copy = el('span')
        copy.append(el('strong', song(item)), el('small', `${item.speaker} · ${origin(item)}`))
        const result = el(
          'span',
          resultLabel(item) + progress(item),
          /失败|未收到/.test(item.result) ? 'sl-bad' : 'sl-result',
        )
        button.append(el('time', stamp(item.started)), copy, result)
        button.onclick = () => select(item.id, true)
        list.append(button)
      }
      if (id) list.firstElementChild?.setAttribute('aria-pressed', 'true')
      else if (data.rows.length) select(data.rows.find((r) => r.id === selected)?.id || data.rows[0].id)
      if (data.total > 20) {
        const count = Math.ceil(data.total / 20)
        for (const [label, delta] of [
          ['上一页', -1],
          ['下一页', 1],
        ]) {
          const b = el('button', label)
          b.disabled = page + delta < 1 || page + delta > count
          b.onclick = () => {
            page += delta
            list.scrollTop = 0
            info.scrollIntoView({block:'start'})
            load()
          }
          pages.append(b)
          if (delta === -1) pages.append(el('span', `${page} / ${count}`))
        }
      }
    } catch (e) {
      if (version === request) info.textContent = e.message
    }
  }
  function filter() {
    if (mode !== 'traces') return
    if (traceId()) recordMenuRoute('#/xiaoai/traces')
    page = 1
    selected = ''
    load()
  }
  form.onsubmit = (e) => {
    e.preventDefault()
    filter()
  }
  form.onreset = () => queueMicrotask(filter)
  const cloud = $('#sl-dialogues'),
    target = $('#sl-device'),
    messages = $('#sl-messages')
  const earlier = $('#sl-earlier'),
    messageStatus = $('#sl-message-status')
  let cursor = null,
    previousDevice = '',
    returnTo = null
  function conversation(row, before) {
    const article = el('article')
    const user = el('p', row.query || '未返回识别文字', 'sl-user')
    article.append(el('time', row.time ? stamp(row.time) : '时间未知'), user, el('span', '小爱', 'sl-name'))
    for (const reply of row.replies) article.append(el('p', reply, 'sl-reply'))
    if (!row.replies.length) article.append(el('small', '小米未返回文字回复'))
    if (row.music || row.trace || row.origin === 'xiaomi' || row.origin === 'hub') {
      const meta = el('div', null, 'sl-meta')
      const hub = row.origin === 'hub' && row.fetched !== false,
        native = row.origin === 'xiaomi'
      const label = hub ? 'MusicHub · 已取流' : native ? '小爱原生 · 音频响应' : '播放来源未确认'
      const source = el('span', label, hub ? 'sl-hub' : native ? 'sl-native' : 'sl-unknown')
      source.title = hub
        ? '音箱请求了 MusicHub 音频，不代表已听完。'
        : native
          ? '小米返回了音频响应，不代表已听完。'
          : '尚未确认音频来源。'
      meta.append(source)
      if (row.result) meta.append(el('span', resultLabel(row)))
      if (row.trace) {
        const link = el('a', '查看播放记录 →')
        link.href = `#/xiaoai/traces/${encodeURIComponent(row.trace)}`
        link.onclick = () => {
          returnTo = { device: target.value, before, trace: row.trace }
        }
        meta.append(link)
      }
      article.append(meta)
    }
    return article
  }
  async function conversations(append = false, refreshDevices = false, restore = null) {
    const version = ++request
    let before = append ? cursor : (restore?.before ?? null)
    if (!append) {
      messages.replaceChildren()
      cursor = null
    }
    earlier.hidden = true
    messageStatus.textContent = '正在读取米家对话…'
    try {
      if (refreshDevices || !target.value) {
        let previous = target.value || previousDevice
        try {
          previous ||= localStorage.getItem('hub-speaker')
        } catch {}
        target.replaceChildren()
        const { devices } = await fetchJSON(api + '/devices')
        if (request !== version) return
        for (const d of devices) target.add(new Option(`${d.name} · ${d.hardware}`, d.id, false, d.id === previous))
        if (!target.value) {
          messageStatus.textContent = '未找到音箱，请先在「设备与播放」连接账号。'
          return
        }
      }
      previousDevice = target.value
      if (restore && restore.device !== target.value) before = null
      const { rows, next } = await post('/conversations', { device: target.value, before })
      if (request !== version) return
      for (const row of rows) {
        const article = conversation(row, before)
        messages.append(article)
        if (restore && restore.trace === row.trace) {
          article.classList.add('sl-focus')
          article.scrollIntoView({ block: 'center' })
        }
      }
      cursor = next
      earlier.hidden = !cursor
      messageStatus.textContent = messages.childElementCount
        ? `已显示 ${messages.childElementCount} 条${cursor ? '' : ' · 小米未提供更早的记录'}`
        : '该设备暂无可读取的对话。'
    } catch (e) {
      if (request !== version) return
      messageStatus.textContent = e.message
      earlier.hidden = !cursor
    }
  }
  target.onchange = () => conversations()
  earlier.onclick = () => conversations(true)
  $('#sl-refresh').onclick = () => (cloud.hidden ? load() : conversations(false, true))
  $('#sl-clear').onclick = async () => {
    if (!confirm('清空当前小米账号的全部播放记录和流转详情？包括筛选范围外的记录，无法恢复。不会删除米家对话。'))
      return
    try {
      await post('/history/clear')
      form.reset()
    } catch (e) {
      toast(e.message)
    }
  }
  window.speakerLog = (tab) => {
    mode = tab
    request++
    detailVersion++
    messages.replaceChildren()
    target.replaceChildren()
    list.replaceChildren()
    detail.replaceChildren()
    earlier.hidden = true
    cursor = null
    if (!mode) {
      returnTo = null
      previousDevice = ''
      return
    }
    cloud.hidden = tab !== 'history'
    for (const node of [form, info, $('#sl-layout'), $('#sl-clear')]) node.hidden = tab !== 'traces'
    $('#sl-heading').textContent = tab === 'history' ? '对话记录' : '播放记录'
    const id = traceId()
    $('#sl-back').hidden = !returnTo
    if (tab === 'history') {
      $('#sl-back').hidden = true
      conversations(false, true, returnTo)
      returnTo = null
      return
    }
    if (id) {
      for (const key of ['device', 'kind', 'from', 'to']) form.elements[key].value = ''
      form.elements.q.value = id
      selected = id
      page = 1
    } else if (form.elements.q.value === selected) {
      form.elements.q.value = ''
    }
    load()
  }
  if (currentSection === 'xiaoai' && ['history', 'traces'].includes(currentSub)) window.speakerLog(currentSub)
})()
