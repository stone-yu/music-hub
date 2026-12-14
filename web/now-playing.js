'use strict'

// This dialog is a second view of the persistent player, not a second player.
{
  const screen = $('#now-playing')
  const media = $('#global-audio')
  const queuePanel = media.parentElement
  const mediaSlot = $('#np-media')
  const seek = $('#np-seek')
  const art = $('#np-art')
  const heading = $('#np-heading')
  const detail = $('#np-detail')
  const clock = $('#np-time')
  const total = $('#np-duration')
  const play = $('#np-play')
  const prev = $('#np-prev')
  const next = $('#np-next')
  const queue = $('#np-queue')
  const lyricsScroll = $('#np-lyrics-scroll')
  const lyricsList = $('#np-lyrics')
  const lyricsStatus = $('#np-lyrics-status')
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)')
  let lastCover = ''
  let lyricTrack = null
  let lyricsRequest
  let lyricTimes = []
  let lyricButtons = []
  let activeLyric = -1
  let followTimer

  const volume = $('#gp-volume-level')
  const mute = $('#gp-mute')
  function syncVolume() {
    volume.value = String(Math.round(media.volume * 100))
    mute.setAttribute('aria-pressed', String(media.muted))
    mute.textContent = media.muted ? '取消静音' : '静音'
  }
  volume.oninput = () => { media.volume = Number(volume.value) / 100; media.muted = false }
  mute.onclick = () => { media.muted = !media.muted }
  media.addEventListener('volumechange', syncVolume)
  syncVolume()

  function placeMedia(parent, before = null) {
    if (media.parentElement === parent) return
    // A connected/state-preserving move keeps the element's native playback and UI state.
    // On older engines move the very same element; never replace it or reassign its source.
    if (parent.moveBefore) parent.moveBefore(media, before)
    else parent.insertBefore(media, before)
  }

  function syncVisual() {
    if (!screen.open) return
    const video = !media.hidden && media.videoWidth > 0
    if (video) placeMedia(mediaSlot)
    art.hidden = video
    mediaSlot.classList.toggle('np-has-video', video)
  }

  function parseLyrics(raw) {
    if (typeof raw !== 'string') return { timed: [], plain: [] }
    const text = raw.replace(/^\uFEFF/, '')
    const offset = Number(text.match(/^\s*\[offset:([+-]?\d+)\]/im)?.[1] || 0) / 1000
    const timed = []
    const plain = []
    for (const line of text.split(/\r\n?|\n/)) {
      const times = []
      const words = line.trim().replace(/^(?:\[\d+:\d{1,2}(?:[.:]\d{1,3})?\]\s*)+/, stamps => {
        for (const [, mins, secs, fraction] of stamps.matchAll(/\[(\d+):(\d{1,2})(?:[.:](\d{1,3}))?\]/g)) {
          const time = Number(mins) * 60 + Number(secs) + Number(`0.${fraction || 0}`) + offset
          if (Number.isFinite(time)) times.push(Math.max(0, time))
        }
        return ''
      }).replace(/<(?:\d+:\d{1,2}(?:\.\d{1,3})?|\d+,\d+)>/g, '').trim()
      if (!words || /^\[[\w-]+:.*\]$/.test(words)) continue
      if (times.length) for (const time of times) timed.push({ time, words })
      else plain.push(words)
    }
    timed.sort((a, b) => a.time - b.time)
    return { timed, plain }
  }

  function centerLyric(instant = false) {
    const row = lyricButtons[activeLyric]?.parentElement
    const top = row ? row.offsetTop + (row.offsetHeight - lyricsScroll.clientHeight) / 2 : 0
    lyricsScroll.scrollTo({ top, behavior: instant || reducedMotion.matches ? 'instant' : 'smooth' })
  }

  function syncLyrics(force = false) {
    if (!lyricTimes.length) return
    const position = media.currentTime
    let low = 0, high = lyricTimes.length
    while (low < high) {
      const middle = (low + high) >>> 1
      if (lyricTimes[middle] <= position) low = middle + 1
      else high = middle
    }
    const current = low - 1
    if (current !== activeLyric) {
      lyricButtons[activeLyric]?.removeAttribute('aria-current')
      activeLyric = current
      lyricButtons[activeLyric]?.setAttribute('aria-current', 'true')
    } else if (!force) return
    if (!followTimer) centerLyric(force)
  }

  function showLyrics(lyrics, emptyMessage) {
    const { timed, plain } = Array.isArray(lyrics?.lines)
      ? lyrics.synced
        ? { timed: lyrics.lines.map(({ start, value }) => ({ time: start / 1000, words: value })), plain: [] }
        : { timed: [], plain: lyrics.lines.map(line => line.value) }
      : parseLyrics(lyrics?.lrc ?? lyrics)
    lyricsList.replaceChildren()
    lyricButtons = []
    lyricTimes = timed.map(line => line.time)
    activeLyric = -1
    clearTimeout(followTimer)
    followTimer = undefined
    const fragment = document.createDocumentFragment()
    for (const { words, time } of timed.length ? timed : plain.map(words => ({ words }))) {
      const row = document.createElement('li')
      if (time !== undefined) {
        const button = document.createElement('button')
        button.type = 'button'
        button.textContent = words
        button.onclick = () => {
          seekPlayback(time)
          clearTimeout(followTimer)
          followTimer = undefined
          syncLyrics(true)
        }
        lyricButtons.push(button)
        row.append(button)
      } else row.textContent = words
      fragment.append(row)
    }
    lyricsList.append(fragment)
    lyricsScroll.hidden = !lyricsList.children.length
    lyricsScroll.classList.toggle('is-synced', !!timed.length)
    lyricsStatus.hidden = lyricsScroll.hidden ? false : !!timed.length
    lyricsStatus.textContent = plain.length && !timed.length ? '歌词 · 暂无时间轴' : emptyMessage
    lyricsScroll.scrollTop = 0
    syncLyrics(true)
  }

  function availableLyrics(track) {
    for (const info of [track, track?.song, track?.musicInfo]) {
      const lyric = info?.lyrics || info?.lyric
      if (typeof lyric === 'string' && lyric.trim()) return lyric
    }
    return ''
  }

  function loadLyrics(track) {
    if (lyricTrack === track) return
    lyricTrack = track
    lyricsRequest?.abort()
    lyricsRequest = undefined
    if (track?.kind !== 'nav' || !track.id) {
      showLyrics(availableLyrics(track), track ? '暂无歌词' : '播放歌曲后显示歌词')
      return
    }
    showLyrics('', '正在读取歌词…')
    const request = new AbortController()
    lyricsRequest = request
    const timeout = setTimeout(() => request.abort(), 10_000)
    fetchJSON(`/api/v1/navidrome/songs/${encodeURIComponent(track.id)}/lyrics`, { signal: request.signal, cache: 'no-store' })
      .then(result => {
        if (screen.open && lyricsRequest === request && track === playQueue[playIndex]) showLyrics(result, '暂无歌词')
      })
      .catch(() => {
        if (screen.open && lyricsRequest === request && track === playQueue[playIndex]) showLyrics('', '暂无可用歌词')
      })
      .finally(() => {
        clearTimeout(timeout)
        if (lyricsRequest === request) lyricsRequest = undefined
      })
  }

  function renderNowPlaying() {
    if (!screen.open) return
    const track = playQueue[playIndex]
    const cover = track?.cover || ''
    const title = $('#gp-title').textContent
    const artist = track ? $('#gp-sub').textContent : '从曲库或网络选择一首歌'
    if (heading.textContent !== title) heading.textContent = title
    if (detail.textContent !== artist) detail.textContent = artist
    const artKey = JSON.stringify([cover, title])
    if (lastCover !== artKey) {
      lastCover = artKey
      art.innerHTML = coverHtml(cover, title, 'np-img', 'np-placeholder')
    }
    const playIcon = media.paused ? PLAY_ICON : PAUSE_ICON
    if (play.innerHTML !== playIcon) play.innerHTML = playIcon
    play.setAttribute('aria-label', media.paused ? '播放' : '暂停')
    play.disabled = prev.disabled = next.disabled = !track
    loadLyrics(track)
    syncVisual()
    syncProgress()
  }

  function syncProgress(event) {
    if (!screen.open) return
    const duration = Number.isFinite(media.duration) && media.duration > 0 ? media.duration : 0
    seek.max = String(duration)
    seek.disabled = !duration
    seek.value = String(duration ? media.currentTime : 0)
    clock.textContent = fmtTime(media.currentTime)
    total.textContent = fmtTime(duration)
    seek.setAttribute('aria-valuetext', `${clock.textContent} / ${total.textContent}`)
    syncLyrics(event?.type === 'seeked')
  }

  function cleanupClosedView() {
    if (screen.open) return
    placeMedia(queuePanel, $('#queue-content'))
    lyricsRequest?.abort()
    lyricsRequest = undefined
    lyricTrack = null
    clearTimeout(followTimer)
    followTimer = undefined
  }

  function closeNowPlaying() {
    screen.close()
    cleanupClosedView()
  }

  $('#gp-open-player').addEventListener('click', event => {
    if (!screen.open) {
      event.currentTarget.focus({ preventScroll: true })
      screen.showModal()
    }
    renderNowPlaying()
  })
  $('#np-close').onclick = closeNowPlaying
  screen.addEventListener('cancel', event => { event.preventDefault(); closeNowPlaying() })
  screen.addEventListener('close', cleanupClosedView)
  prev.innerHTML = $('#gp-prev').innerHTML
  next.innerHTML = $('#gp-next').innerHTML
  prev.onclick = playPrev
  next.onclick = playNext
  play.onclick = togglePlay
  queue.onclick = () => { closeNowPlaying(); showQueuePanel() }
  seek.oninput = () => { seekPlayback(Number(seek.value)); syncProgress() }
  for (const name of ['timeupdate', 'durationchange', 'seeking', 'seeked']) media.addEventListener(name, syncProgress)
  for (const name of ['play', 'pause', 'loadedmetadata', 'resize', 'emptied']) media.addEventListener(name, renderNowPlaying)
  new MutationObserver(renderNowPlaying).observe($('#gp-title'), { childList: true })

  function pauseFollow() {
    if (!lyricTimes.length) return
    clearTimeout(followTimer)
    followTimer = setTimeout(() => {
      followTimer = undefined
      if (screen.open) centerLyric()
    }, 6000)
  }
  for (const name of ['wheel', 'touchmove']) lyricsScroll.addEventListener(name, pauseFollow, { passive: true })
  lyricsScroll.addEventListener('keydown', event => {
    if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End'].includes(event.key)) pauseFollow()
  })
  window.addEventListener('resize', () => {
    if (screen.open && lyricTimes.length && !followTimer) centerLyric(true)
  })
}
