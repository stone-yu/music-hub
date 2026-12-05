'use strict'

// A second view of the existing player, not a second media instance.
{
  const screen = $('#now-playing')
  const media = $('#global-audio')
  const seek = $('#np-seek')
  const art = $('#np-art')
  let lastCover = null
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

  function renderNowPlaying() {
    if (!screen.open) return
    const track = playQueue[playIndex]
    const [title, ...artist] = (track?.label || '未播放').split(' - ')
    $('#np-heading').textContent = title
    $('#np-detail').textContent = artist.join(' - ') || (track ? $('#gp-sub').textContent : '从曲库或网络选择一首歌')
    const cover = track?.cover || ''
    const artKey = JSON.stringify([cover, title])
    if (lastCover !== artKey) {
      lastCover = artKey
      art.innerHTML = coverHtml(cover, title, 'np-img', 'np-placeholder')
    }
    const duration = Number.isFinite(media.duration) && media.duration > 0 ? media.duration : 0
    seek.max = String(duration)
    seek.disabled = !duration
    seek.value = String(duration ? media.currentTime : 0)
    $('#np-time').textContent = fmtTime(media.currentTime)
    $('#np-duration').textContent = fmtTime(duration)
    $('#np-play').innerHTML = media.paused ? PLAY_ICON : PAUSE_ICON
    $('#np-play').disabled = !track
    $('#np-prev').disabled = !track
    $('#np-next').disabled = !track
  }

  $('#gp-icon').addEventListener('click', () => {
    if (media.videoWidth && !media.hidden) { showQueuePanel(); return }
    if (!screen.open) screen.showModal()
    renderNowPlaying()
  })
  $('#np-close').onclick = () => screen.close()
  screen.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || !screen.open) return
    event.preventDefault()
    screen.close()
  })
  $('#np-prev').innerHTML = $('#gp-prev').innerHTML
  $('#np-next').innerHTML = $('#gp-next').innerHTML
  $('#np-prev').onclick = playPrev
  $('#np-next').onclick = playNext
  $('#np-play').onclick = togglePlay
  $('#np-queue').onclick = () => { screen.close(); showQueuePanel() }
  seek.oninput = () => seekPlayback(Number(seek.value))
  for (const name of ['play', 'pause', 'timeupdate', 'durationchange', 'emptied']) media.addEventListener(name, renderNowPlaying)
  media.addEventListener('loadedmetadata', () => {
    if (screen.open && media.videoWidth && !media.hidden) screen.close()
    renderNowPlaying()
  })
  new MutationObserver(renderNowPlaying).observe($('#gp-title'), { childList: true })
}
