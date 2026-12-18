import assert from 'node:assert/strict'
import test from 'node:test'
import { clientLyrics } from '../src/core/search/client-lyrics.js'
import type { MusicInfo } from '../src/core/adapters/common.js'

test('client lyrics accepts only provider identifiers and never client-supplied URLs', async () => {
  const calls: Array<[string, MusicInfo, object]> = []
  const lyric = async (platform: string, track: MusicInfo, options: object) => {
    calls.push([platform, track, options])
    return { lyric: '[00:00]测试歌词' }
  }
  for (const platform of ['wy', 'kw']) {
    assert.equal(
      await clientLyrics({ platform, musicInfo: { songmid: '123', lrcUrl: 'http://attacker.invalid/x' } }, { lyric }),
      '[00:00]测试歌词',
    )
  }
  assert.equal(
    await clientLyrics({ platform: 'tx', musicInfo: { songmid: '0012AbcdEF99XY' } }, { lyric }),
    '[00:00]测试歌词',
  )
  assert.equal(
    await clientLyrics(
      {
        platform: 'kg',
        musicInfo: { songmid: '123', hash: 'a'.repeat(32), name: '晴天', lrcUrl: 'http://attacker.invalid/x' },
      },
      { lyric },
    ),
    '[00:00]测试歌词',
  )
  assert.deepEqual(calls.at(-1)![1].lrcUrl, undefined)
  assert.equal(
    calls.every(([, , option]) => 'candidateOnly' in option),
    true,
  )
  for (const body of [
    { platform: 'wy', musicInfo: { songmid: '../other' } },
    { platform: 'wy', musicInfo: { songmid: '0' } },
    { platform: 'tx', musicInfo: { songmid: '123' } },
    { platform: 'kg', musicInfo: { songmid: '123', hash: 'x'.repeat(32), name: '晴天' } },
    { platform: 'kg', musicInfo: { songmid: '123', hash: 'a'.repeat(32) } },
    { platform: 'mg', musicInfo: { songmid: '123', name: '' } },
    { platform: 'unknown', musicInfo: { songmid: '123' } },
    null,
  ])
    assert.equal(await clientLyrics(body, { lyric }), null)
  assert.equal(calls.length, 4)
})

test('client lyrics for Migu searches by title and requires the original song ID', async () => {
  const found: MusicInfo = {
    source: 'mg',
    songmid: '456',
    name: '晴天',
    singer: '周杰伦',
    types: [],
    _types: {},
    lrcUrl: 'https://d.musicapp.migu.cn/data/oss/test.lrc',
  }
  const calls: string[] = []
  const deps = {
    search: async (_platform: string, keyword: string) => {
      calls.push(keyword)
      return { list: found.songmid === '456' ? [found] : [], allPage: 1, total: 1, limit: 20, source: 'mg' }
    },
    lyric: async (_platform: string, track: MusicInfo, options: object) => {
      assert.equal(track, found)
      assert.deepEqual(options, { candidateOnly: true })
      return { lyric: '[00:00]咪咕歌词' }
    },
  }
  assert.equal(
    await clientLyrics({ platform: 'mg', musicInfo: { songmid: '456', name: '晴天' } }, deps),
    '[00:00]咪咕歌词',
  )
  found.songmid = 'other'
  assert.equal(await clientLyrics({ platform: 'mg', musicInfo: { songmid: '456', name: '晴天' } }, deps), null)
  assert.deepEqual(calls, ['晴天', '晴天'])
})
