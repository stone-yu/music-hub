import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

process.env.CONFIG_DIR = process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'musichub-history-'))
const { speakerHistory } = await import('../src/core/xiaoai/history.js')
const { initDb } = await import('../src/core/db/index.js')
const speaker = { id: '1', name: '书房', hardware: 'LX05', presence: 'online' }

test('old playback status without a receipt is not proof of source', () => {
  const original = speakerHistory(Date.now)
  const id = original.begin('legacy', speaker, 'Navidrome', '旧数据', '')
  original.record(id, '设备反馈 · 播放中', '设备播放中')
  initDb().exec('ALTER TABLE speaker_history DROP COLUMN fetched')
  const reopened = speakerHistory(Date.now)
  for (const item of [reopened.detail('legacy', id), reopened.list('legacy', {}).rows[0]]) {
    assert.equal(item?.fetched, false)
    assert.equal(item?.source, '来源未确认')
    assert.equal(item?.result, '设备播放中')
  }
})

test('only the actual audio receipt confirms the source in both history views', () => {
  let clock = Date.now()
  const history = speakerHistory(() => clock)
  const id = history.begin('alice', speaker, '音乐搜索', '等待匹配', '')
  const check = (source: string, fetched: boolean) => {
    for (const item of [history.detail('alice', id), history.list('alice', {}).rows[0]]) {
      assert.equal(item?.fetched, fetched)
      assert.equal(item?.source, source)
    }
  }
  history.matched(id, 'Navidrome', '晴天', '周杰伦')
  check('待确认', false)
  history.record(id, '小米云接受指令', '等待取流')
  check('待确认', false)
  clock += 3600001
  check('来源未确认', false)
  for (const result of ['未收到取流', '未接管', '取流失败', '推送失败', '已取消']) {
    history.record(id, result, result)
    check('未取流', false)
  }
  history.fetched(id, 'wy')
  check('wy', true)
  history.matched(id, 'Navidrome', '晴天', '周杰伦')
  history.fetched(id)
  check('wy', true)
  assert.equal(speakerHistory(() => clock).detail('alice', id)?.source, 'wy')
  const web = history.begin('bob', speaker, 'Navidrome', '稻香', '')
  history.fetched(web)
  assert.equal(history.detail('bob', web)?.source, 'Navidrome')
})
