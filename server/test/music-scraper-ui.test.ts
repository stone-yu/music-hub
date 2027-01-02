import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const html = readFileSync(new URL('../../web/index.html', import.meta.url), 'utf8')
const app = readFileSync(new URL('../../web/app.js', import.meta.url), 'utf8')
const script = readFileSync(new URL('../../web/music-scraper.js', import.meta.url), 'utf8')
const css = readFileSync(new URL('../../web/music-scraper.css', import.meta.url), 'utf8')

test('MusicHub sidebar exposes the music scraper page and loads its assets', () => {
  assert.match(html, /data-section="scraper"/)
  assert.match(html, /<span>音乐刮削<\/span>/)
  assert.match(html, /id="view-scraper"/)
  assert.match(html, /id="music-scraper-app"/)
  assert.match(html, /id="scraper-info"/)
  assert.match(html, /href="\/music-scraper\.css\?v=4"/)
  assert.match(html, /src="\/music-scraper\.js\?v=4"/)
  assert.match(html, /id="task-scrape-list"/)
  assert.match(html, /音乐刮削任务/)
  assert.match(app, /scraper: \[\['批量刮削','scraper','','batch'\]\]/)
  assert.match(app, /if \(view === 'scraper'\) window\.musicScraper\?\.\('open'\)/)
  assert.match(css, /\.scraper-layout/)
})

test('music scraper page offers directory/file selection and selectable scrape fields', () => {
  for (const text of ['选择目录或歌曲文件', '选择刮削内容', '歌曲图片', '歌词', '专辑', '艺人', '流派', '标签', '开始自动刮削']) {
    assert.ok(script.includes(text), `missing scraper UI copy: ${text}`)
  }
  assert.match(script, /\/api\/v1\/music-scraper\/browse/)
  assert.match(script, /\/api\/v1\/music-scraper\/jobs/)
  assert.match(script, /\/api\/v1\/music-scraper\/file-info/)
  assert.match(script, /\/api\/v1\/music-scraper\/cover/)
  assert.match(script, /查看当前歌曲信息/)
  assert.match(script, /歌曲标签/)
  assert.match(script, /更换封面/)
  assert.match(script, /保存修改/)
  assert.match(script, /method: 'PATCH'/)
  assert.match(script, /多个标签用/)
  assert.match(script, /标签变更：/)
  assert.match(app, /renderScraperTasks/)
  assert.match(app, /taskScrapeCardHtml/)
  assert.match(app, /\/api\/v1\/music-scraper\/jobs/)
  assert.match(app, /查看每首歌曲的标签变更/)
  assert.match(script, /selectedDirs/)
  assert.match(script, /selectedFiles/)
  assert.match(script, /fields:/)
})
