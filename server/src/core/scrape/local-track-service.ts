import { randomUUID } from 'node:crypto'
import { config, MUSIC_DIR } from '../config.js'
import { localTrackIndex } from '../db/local-track-index.js'
import { navidromeClient, type NavidromeClient } from '../navidrome/client.js'
import { LocalTrackError, LocalTrackService } from './local-track.js'

type SongClient = Pick<NavidromeClient, 'getSong'>
const activeClient = () => navidromeClient
const songLookups = new WeakMap<SongClient, Map<string, ReturnType<SongClient['getSong']>>>()

export async function lookupSong(id: string, getClient: () => SongClient = activeClient) {
  const client = getClient()
  let pending = songLookups.get(client)
  if (!pending) { pending = new Map(); songLookups.set(client, pending) }
  // The sheet requests both the upstream path and metadata; share only the in-flight lookup.
  let request = pending.get(id)
  if (!request) {
    const lookups = pending
    request = client.getSong(id).finally(() => { lookups.delete(id) })
    pending.set(id, request)
  }
  const song = await request
  if (client !== getClient()) throw new LocalTrackError(409, 'file_changed', 'Navidrome 连接已变化，请重试。')
  return song
}

let currentClient = navidromeClient
let connectionRevision = randomUUID()
export function getLocalTrackMappings() {
  if (currentClient !== navidromeClient) {
    currentClient = navidromeClient
    connectionRevision = randomUUID()
  }
  const { libraryMappings, libraryLocalDir: localDir, libraryRemoteDir: remoteDir } = config.scrape
  return { mappings: libraryMappings ?? (localDir && remoteDir ? [{ localDir, remoteDir }] : []), revision: connectionRevision }
}

// Demand and warming use the same in-memory cache, persistent index and probe concurrency.
export const localTrackService = new LocalTrackService({
  dataRoot: MUSIC_DIR,
  getMappings: getLocalTrackMappings,
  getSongPath: lookupSong,
  index: localTrackIndex,
})
