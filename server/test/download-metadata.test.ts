import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import type { MusicInfo } from '../src/core/adapters/common.js'
import { embedFlac, embedMp3, type DownloadMeta } from '../src/core/download/index.js'
import {
  collectProviderDownloadMeta, createDownloadMetadataEnricher, mergeDownloadTagMeta,
} from '../src/core/download/metadata.js'

const song = (overrides: Partial<MusicInfo> = {}): MusicInfo => ({
  source: 'wy', songmid: '1', name: '夜曲', singer: '周杰伦', albumName: '', types: [], _types: {}, ...overrides,
})

function probeTags(file: string): Record<string, string> {
  const output = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format_tags', '-of', 'json', file], { encoding: 'utf8' })
  const parsed = JSON.parse(output) as { format?: { tags?: Record<string, string> } }
  return Object.fromEntries(Object.entries(parsed.format?.tags ?? {}).map(([key, value]) => [key.toLowerCase(), value]))
}

test('download metadata merges provider tags, release fields and candidate enrichment', async () => {
  const primary = song({ tags: { genre: '流行', trackTotal: 12 } })
  const effective = song({
    source: 'tx', albumName: '十一月的萧邦', date: '2005-11-01', trackNumber: '7', discNumber: '2',
    tags: { albumArtist: '周杰伦', composer: '周杰伦', bpm: 120, compilation: 1 },
  })
  const base = collectProviderDownloadMeta(primary, effective)
  assert.equal(base.genre, '流行')
  assert.equal(base.albumArtist, '周杰伦')
  assert.equal(base.date, '2005-11-01')
  assert.equal(base.trackNumber, 7)
  assert.equal(base.trackTotal, 12)
  assert.equal(base.discNumber, 2)
  assert.equal(base.composer, '周杰伦')
  assert.equal(base.bpm, 120)
  assert.equal(base.compilation, 1)
  const merged = mergeDownloadTagMeta(base, { genre: '摇滚', isrc: 'USAAA0000001', publisher: 'Label' })
  assert.equal(merged.genre, '流行')
  assert.equal(merged.isrc, 'USAAA0000001')
  assert.equal(merged.publisher, 'Label')

  let searches = 0
  let lyricCalls = 0
  const enrich = createDownloadMetadataEnricher({
    hasReadySources: () => true,
    timeoutMs: 1000,
    createLookup: () => ({
      async search(keyword: string) {
        searches++
        assert.match(keyword, /夜曲/)
        return { results: [{ platform: 'tx', ok: true, list: [{
          name: '夜曲', singer: '周杰伦', albumName: '十一月的萧邦', img: 'https://p2.music.126.net/cover.jpg',
          candidateId: 'candidate-1', date: '2005-11-01', trackNumber: '7', discNumber: '2',
          tags: { genre: '流行', albumArtist: '周杰伦', lyricist: '方文山', isrc: 'USAAA0000001', bpm: 120 },
        }] }] }
      },
      async lyrics(candidateId: string) {
        lyricCalls++
        assert.equal(candidateId, 'candidate-1')
        return { lyrics: '[00:01.00]候选歌词' }
      },
    }) as never,
  })
  const extra = await enrich(primary, effective, { cover: true, lyric: true })
  assert.equal(searches, 1)
  assert.equal(lyricCalls, 1)
  assert.equal(extra.album, '十一月的萧邦')
  assert.equal(extra.meta.lyricist, '方文山')
  assert.equal(extra.meta.isrc, 'USAAA0000001')
  assert.equal(extra.meta.albumArtist, '周杰伦')
  assert.equal(extra.coverUrl, 'https://p2.music.126.net/cover.jpg')
  assert.equal(extra.lyric, '[00:01.00]候选歌词')
  const mergedAll = mergeDownloadTagMeta(base, extra.meta)
  assert.equal(mergedAll.lyricist, '方文山')
  assert.equal(mergedAll.isrc, 'USAAA0000001')

  const disabled = createDownloadMetadataEnricher({
    hasReadySources: () => false,
    createLookup: () => { throw new Error('should not create lookup') },
  })
  assert.deepEqual(await disabled(primary, effective, { cover: true, lyric: true }), { meta: {} })
})

test('embedMp3 and embedFlac write complete downloaded metadata', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'music-hub-download-meta-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const mp3 = path.join(dir, 'song.mp3')
  const flac = path.join(dir, 'song.flac')
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=mono', '-t', '0.2', '-c:a', 'libmp3lame', mp3])
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=mono', '-t', '0.2', '-c:a', 'flac', flac])
  const meta: DownloadMeta = {
    name: '夜曲', singer: '周杰伦', album: '十一月的萧邦', albumArtist: '周杰伦',
    genre: '流行', date: '2005-11-01', trackNumber: 7, trackTotal: 12,
    discNumber: 2, discTotal: 2, composer: '周杰伦', lyricist: '方文山',
    language: 'zho', isrc: 'USAAA0000001', bpm: 120, compilation: 1,
    publisher: 'Sony', copyright: '© Test', comment: 'comment test',
    tags: '华语;流行', lyric: '[00:01]{00}歌词',
  }
  embedMp3(mp3, meta, null)
  await embedFlac(flac, meta, null)
  const mp3Tags = probeTags(mp3)
  assert.equal(mp3Tags.genre, '流行')
  assert.equal(mp3Tags.album_artist, '周杰伦')
  assert.equal(mp3Tags.track, '7/12')
  assert.equal(mp3Tags.disc, '2/2')
  assert.equal(mp3Tags.composer, '周杰伦')
  assert.equal(mp3Tags.text, '方文山')
  assert.equal(mp3Tags.tsrc, 'USAAA0000001')
  assert.equal(mp3Tags.tbpm, '120')
  assert.equal(mp3Tags.publisher, 'Sony')
  assert.equal(mp3Tags.copyright, '© Test')
  assert.equal(mp3Tags.comment, 'comment test')
  assert.equal(mp3Tags.tags, '华语;流行')
  assert.equal(mp3Tags['lyrics-chi'], '[00:01]{00}歌词')
  const flacTags = probeTags(flac)
  assert.equal(flacTags.genre, '流行')
  assert.equal(flacTags.album_artist, '周杰伦')
  assert.equal(flacTags.date, '2005-11-01')
  assert.equal(flacTags.track, '7')
  assert.equal(flacTags.tracktotal, '12')
  assert.equal(flacTags.disc, '2')
  assert.equal(flacTags.disctotal, '2')
  assert.equal(flacTags.composer, '周杰伦')
  assert.equal(flacTags.lyricist, '方文山')
  assert.equal(flacTags.language, 'zho')
  assert.equal(flacTags.isrc, 'USAAA0000001')
  assert.equal(flacTags.bpm, '120')
  assert.equal(flacTags.compilation, '1')
  assert.equal(flacTags.publisher, 'Sony')
  assert.equal(flacTags.copyright, '© Test')
  assert.equal(flacTags.comment, 'comment test')
  assert.equal(flacTags.tags, '华语;流行')
  assert.equal(flacTags.lyrics, '[00:01]{00}歌词')
  assert.ok(readFileSync(mp3).length > 0)
})
