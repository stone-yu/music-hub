;(() => {
  const api = '/api/v1/xiaoai',
    form = $('#sl-filter'),
    list = $('#sl-items'),
    detail = $('#sl-detail'),
    pages = $('#sl-pages')
  const info = $('#sl-info'),
    modal = $('#sl-import'),
    speaker = $('#sl-speaker'),
    confirmButton = $('#sl-confirm')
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
  const origin = (item) =>
    item.kind === 'voice' ? '语音点歌' : `网页推送 · ${PLATFORM_NAME[item.source] || item.source}`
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
    if (mode === 'history') {
      openSection('xiaoai', 2)
      return
    }
    const version = ++detailVersion
    for (const button of list.children) button.setAttribute('aria-pressed', String(button.dataset.id === id))
    detail.hidden = false
    detail.textContent = '正在读取流转节点…'
    fetchJSON(api + '/history/' + encodeURIComponent(id))
      .then((item) => {
        if (version !== detailVersion) return
        const steps = el('ol')
        for (const event of item.events) {
          const li = el('li', null, event.bad ? 'sl-bad' : '')
          li.append(el('time', stamp(event.at)), el('span', event.label))
          steps.append(li)
        }
        detail.replaceChildren(
          el('h3', song(item)),
          el('p', `${item.speaker} · ${origin(item)}`),
          el('code', `ID ${item.id}`),
          steps,
          el(
            'small',
            item.kind === 'voice'
              ? '语音识别不代表实际播放。'
              : '进度为设备最近上报值。音频传输完成不代表播放完毕，设备可能已切换到其他内容。',
          ),
        )
        if (focus && matchMedia('(max-width: 960px)').matches) detail.scrollIntoView({ block: 'start' })
      })
      .catch((e) => {
        if (version === detailVersion) detail.textContent = e.message
      })
  }
  async function load() {
    const version = ++request
    detailVersion++
    detail.hidden = true
    detail.replaceChildren()
    list.replaceChildren()
    pages.replaceChildren()
    info.textContent = '正在读取记录…'
    const args = new URLSearchParams(new FormData(form))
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
        ? `共 ${data.total} 条 · 保留 90 天 · ${mode === 'history' ? '选择一条查看歌曲流转' : '时间按本地时区显示'}`
        : '没有符合条件的记录。推送歌曲后可在此查看，语音点歌需手动导入。'
      for (const item of data.rows) {
        const button = el('button', null, 'sl-item')
        button.dataset.id = item.id
        const copy = el('span')
        copy.append(el('strong', song(item)), el('small', `${item.speaker} · ${origin(item)}`))
        const result = el(
          'span',
          item.result + progress(item),
          /失败|未收到/.test(item.result) ? 'sl-bad' : 'sl-result',
        )
        button.append(el('time', stamp(item.started)), copy, result)
        button.onclick = () => select(item.id, true)
        list.append(button)
      }
      if (mode === 'traces' && data.rows.length)
        select(data.rows.find((r) => r.id === selected)?.id || data.rows[0].id)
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
  form.onsubmit = (e) => {
    e.preventDefault()
    page = 1
    selected = ''
    load()
  }
  form.onreset = () => {
    page = 1
    selected = ''
    queueMicrotask(() => {
      if (mode) load()
    })
  }
  const cloud = $('#sl-dialogues'),
    target = $('#sl-device'),
    messages = $('#sl-messages')
  const earlier = $('#sl-earlier'),
    messageStatus = $('#sl-message-status')
  let cursor = null
  function toggleCloud(active) {
    request++
    detailVersion++
    cloud.hidden = !active
    for (const node of [form, info, $('#sl-layout'), $('#sl-voice'), $('#sl-clear')]) node.hidden = active
    $('#sl-local').setAttribute('aria-pressed', String(!active))
    $('#sl-cloud').setAttribute('aria-pressed', String(active))
    messages.replaceChildren()
    target.replaceChildren()
    earlier.hidden = true
    cursor = null
  }
  async function conversations(append = false, refreshDevices = false) {
    const version = ++request
    const before = append ? cursor : null
    if (!append) {
      messages.replaceChildren()
      cursor = null
    }
    earlier.hidden = true
    messageStatus.textContent = '正在读取米家对话…'
    try {
      if (refreshDevices || !target.value) {
        let previous = target.value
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
      const { rows, next } = await post('/conversations', { device: target.value, before })
      if (request !== version) return
      for (const row of rows) {
        const article = el('article')
        article.append(
          el('time', row.time ? stamp(row.time) : '时间未知'),
          el('strong', row.query || '未返回识别文字'),
        )
        for (const reply of row.replies) article.append(el('p', reply))
        if (!row.replies.length) article.append(el('small', '小米未返回文字回复'))
        messages.append(article)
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
  $('#sl-cloud').onclick = () => {
    if (cloud.hidden) {
      toggleCloud(true)
      conversations()
    }
  }
  $('#sl-local').onclick = () => {
    if (!cloud.hidden) {
      toggleCloud(false)
      load()
    }
  }
  target.onchange = () => conversations()
  earlier.onclick = () => conversations(true)
  $('#sl-refresh').onclick = () => (cloud.hidden ? load() : conversations(false, true))
  $('#sl-clear').onclick = async () => {
    if (!confirm('清空当前小米账号的全部使用记录和流转详情？包括筛选范围外的记录，无法恢复。')) return
    try {
      await post('/history/clear')
      form.reset()
    } catch (e) {
      toast(e.message)
    }
  }
  $('#sl-voice').onclick = async () => {
    modal.showModal()
    speaker.replaceChildren()
    confirmButton.disabled = true
    const notice = $('#sl-notice')
    notice.textContent = '正在获取设备…'
    try {
      const { devices } = await fetchJSON(api + '/devices')
      for (const d of devices) speaker.add(new Option(d.name + ' · ' + d.hardware, d.id))
      notice.textContent = devices.length ? '' : '请先连接小米账号并确认设备在线。'
      confirmButton.disabled = !devices.length
    } catch (e) {
      notice.textContent = e.message
    }
  }
  $('#sl-cancel').onclick = () => modal.close()
  confirmButton.onclick = async () => {
    confirmButton.disabled = true
    try {
      const { added } = await post('/voice/import', { device: speaker.value, confirm: true })
      modal.close()
      toast(`新增 ${added} 条语音点歌记录`)
      form.reset()
    } catch (e) {
      $('#sl-notice').textContent = e.message
      confirmButton.disabled = false
    }
  }
  window.speakerLog = (tab) => {
    mode = tab
    toggleCloud(false)
    $('#sl-tabs').hidden = tab !== 'history'
    request++
    detailVersion++
    if (modal.open) modal.close()
    if (!mode) {
      list.replaceChildren()
      detail.replaceChildren()
      return
    }
    $('#sl-heading').textContent = tab === 'history' ? '使用记录' : '歌曲流转'
    $('#sl-layout').classList.toggle('sl-split', tab === 'traces')
    load()
  }
  if (currentSection === 'xiaoai' && currentSub) window.speakerLog(currentSub)
})()
