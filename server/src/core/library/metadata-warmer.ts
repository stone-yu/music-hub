import { mappedTrackPath } from '../scrape/local-track.js'
import type { NavidromeSong } from '../navidrome/client.js'
import { librarySongPath } from './reader.js'

// Warming only a fraction of the 4096-row index leaves room for demand reads.
const MAX_PATHS = 512
const START_DELAY_MS = 2_000
const TRACK_INTERVAL_MS = 500
const BUSY_RETRY_MS = 2_000

function canonical(remotePath: string): string {
  return remotePath.replace(/\/{2,}/gu, '/').replace(/^\.\//u, '').replace(/\/$/u, '')
}

/** Select a small recent/played tranche from the current catalog, without any filesystem work. */
export function selectWarmPaths(songs: readonly NavidromeSong[], mappings: readonly { remoteDir: string }[], limit = MAX_PATHS): string[] {
  if (!mappings.length || limit <= 0) return []
  const prefixes = new Set(mappings.map(m => canonical(m.remoteDir)))
  const selected: { path: string; activity: number; plays: number }[] = []
  const selectedPaths = new Set<string>()
  for (const song of songs) {
    const rawPath = librarySongPath(song)
    if (!rawPath) continue
    const candidate = canonical(rawPath)
    if (selectedPaths.has(candidate) || prefixes.has(candidate)
      || !mappings.some(mapping => mappedTrackPath(mapping.remoteDir, rawPath))) continue
    const activity = Math.max(Date.parse(song.created ?? '') || 0, Date.parse(song.played ?? '') || 0)
    const plays = song.playCount ?? 0
    let lo = 0
    let hi = selected.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      const { activity: otherActivity, plays: otherPlays } = selected[mid]
      if (activity > otherActivity || (activity === otherActivity && plays > otherPlays)) hi = mid
      else lo = mid + 1
    }
    if (lo >= limit) continue
    if (selected.length === limit) selectedPaths.delete(selected.pop()!.path)
    selected.splice(lo, 0, { path: candidate, activity, plays })
    selectedPaths.add(candidate)
  }
  return selected.map(item => item.path)
}

export type WarmOutcome = 'done' | 'busy' | 'unavailable'
type Schedule = (delay: number, run: () => void) => () => void

function unrefTimer(delay: number, run: () => void): () => void {
  const timer = setTimeout(run, delay)
  timer.unref()
  return () => clearTimeout(timer)
}

/** One worker shared by all plans, including when an aborted probe is still draining. */
export function createMetadataWarmer(warm: (path: string, signal: AbortSignal) => Promise<WarmOutcome>, schedule: Schedule = unrefTimer) {
  let current: { generation: string; paths: string[]; cursor: number; abort: AbortController } | undefined
  let cancelTimer: (() => void) | undefined
  let inFlight: Promise<void> | undefined
  let stopped = false

  function queue(delay = START_DELAY_MS): void {
    if (stopped || cancelTimer || inFlight || !current || current.cursor >= current.paths.length) return
    cancelTimer = schedule(delay, () => {
      cancelTimer = undefined
      const plan = current!
      const { signal } = plan.abort
      let nextDelay = TRACK_INTERVAL_MS
      inFlight = Promise.resolve().then(async () => {
        if (signal.aborted) return
        const outcome = await warm(plan.paths[plan.cursor], signal).catch(() => 'done' as const)
        if (signal.aborted) return
        if (outcome === 'busy') nextDelay = BUSY_RETRY_MS
        else if (outcome === 'unavailable') plan.cursor = plan.paths.length
        else plan.cursor++
      }).finally(() => {
        inFlight = undefined
        queue(current === plan ? nextDelay : START_DELAY_MS)
      })
    })
  }

  function invalidate(): void {
    cancelTimer?.()
    cancelTimer = undefined
    current?.abort.abort()
    current = undefined
  }

  return {
    replace(generation: string, paths: readonly string[]): void {
      if (stopped) return
      const next = [...new Set(paths)].slice(0, MAX_PATHS)
      if (current?.generation === generation && current.cursor < current.paths.length
        && next.length === current.paths.length && next.every((path, i) => path === current?.paths[i])) return
      invalidate()
      if (next.length) current = { generation, paths: next, cursor: 0, abort: new AbortController() }
      queue()
    },
    async stop(): Promise<void> {
      stopped = true
      invalidate()
      await inFlight
    },
  }
}
