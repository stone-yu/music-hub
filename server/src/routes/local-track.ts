import { randomUUID } from 'node:crypto'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { config, MUSIC_DIR } from '../core/config.js'
import { localTrackIndex } from '../core/db/local-track-index.js'
import { library } from '../core/library/cache.js'
import { navidromeClient, type NavidromeClient } from '../core/navidrome/client.js'
import { LocalTrackError, LocalTrackService, localTrackCapabilities, MAX_COVER_BASE64_LENGTH } from '../core/scrape/local-track.js'
import { canViewApiRecords, isKeyCall, requireApiKey } from './auth.js'

type SongClient = Pick<NavidromeClient, 'getSong'>
const activeClient = () => navidromeClient
const songLookups = new WeakMap<SongClient, Map<string, ReturnType<SongClient['getSong']>>>()

async function lookupSong(id: string, getClient: () => SongClient = activeClient) {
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
const service = new LocalTrackService({
  dataRoot: MUSIC_DIR,
  getMappings: () => {
    if (currentClient !== navidromeClient) {
      currentClient = navidromeClient
      connectionRevision = randomUUID()
    }
    const { libraryMappings, libraryLocalDir: localDir, libraryRemoteDir: remoteDir } = config.scrape
    return { mappings: libraryMappings ?? (localDir && remoteDir ? [{ localDir, remoteDir }] : []), revision: connectionRevision }
  },
  getSongPath: lookupSong,
  index: localTrackIndex,
})

interface TrackRouteOptions {
  localTrackService?: Pick<LocalTrackService, 'read' | 'update' | 'readByPath' | 'updateByPath' | 'readCover' | 'readCoverByPath'>
  getNavidromeClient?: () => SongClient
  onUpdated?: () => void
}

const metadataBodyLimit = 128 * 1024
const writeMetadataBodyLimit = metadataBodyLimit + MAX_COVER_BASE64_LENGTH
const clientMetadataOptions = {
  bodyLimit: metadataBodyLimit,
  onRequest: async (req: FastifyRequest, reply: FastifyReply) => {
    if (!requireApiKey(req, reply)) return reply
  },
}

export async function localTrackRoutes(app: FastifyInstance, options: TrackRouteOptions = {}): Promise<void> {
  const tracks = options.localTrackService ?? service
  let scanTimer: ReturnType<typeof setTimeout> | undefined
  const scheduleScan = (client: typeof navidromeClient, delay = 400): void => {
    if (scanTimer) clearTimeout(scanTimer)
    scanTimer = setTimeout(() => {
      scanTimer = undefined
      if (client !== navidromeClient) return
      if (library.getStatus().loading) scheduleScan(client, 1_000)
      else library.refresh(true)
    }, delay)
    scanTimer.unref()
  }
  app.addHook('onClose', async () => { if (scanTimer) clearTimeout(scanTimer) })
  const run = async <T>(reply: FastifyReply, action: () => Promise<T>, attemptedPath?: () => string | undefined) => {
    reply.header('Cache-Control', 'no-store')
    try {
      return await action()
    } catch (err) {
      const candidate = attemptedPath?.()
      const details = candidate ? { localAttemptPath: candidate } : {}
      if (err instanceof LocalTrackError) return reply.code(err.statusCode).send({ error: err.message, code: err.code, ...details })
      return reply.code(500).send({ error: '本地音频元数据操作失败。', code: 'local_track_io', ...details })
    }
  }
  const runForId = <T>(id: string, reply: FastifyReply, action: () => Promise<T>, attemptedPath?: () => string | undefined) => run(reply, async () => {
    if (!id || id.length > 256 || /[\u0000-\u001f\u007f]/u.test(id)) {
      throw new LocalTrackError(400, 'invalid_track_id', '歌曲 ID 无效。')
    }
    return action()
  }, attemptedPath)
  const withRefresh = async <T>(action: () => Promise<T>) => {
    const client = navidromeClient
    const result = await action()
    if (options.onUpdated) options.onUpdated()
    else if (!options.localTrackService && client === navidromeClient) scheduleScan(client)
    return result
  }

  app.get<{ Params: { id: string } }>('/api/v1/local-tracks/:id', async (req, reply) => {
    if (!canViewApiRecords(req) || isKeyCall(req)) return runForId(req.params.id, reply, () => tracks.read(req.params.id))
    let candidate: string | undefined
    return runForId(req.params.id, reply,
      () => tracks.read(req.params.id, filename => { candidate = filename }),
      () => candidate)
  })

  // Navidrome's own path is useful for setting up a mapping and does not
  // depend on a readable local file, a configured mapping, or media probes.
  app.get<{ Params: { id: string } }>('/api/v1/local-tracks/:id/path', async (req, reply) => (
    runForId(req.params.id, reply, async () => {
      const song = await lookupSong(req.params.id, options.getNavidromeClient)
      const candidate = song?.path
      const navidromePath = typeof candidate === 'string' && candidate.length <= 4096 && candidate.trim()
        && !/[\u0000-\u001f\u007f]/u.test(candidate) && !/^\s*[a-z][a-z0-9+.-]*:\/\//iu.test(candidate) ? candidate : null
      return { navidromePath }
    })
  ))

  app.patch<{ Params: { id: string }; Body: unknown }>('/api/v1/local-tracks/:id/metadata', { bodyLimit: writeMetadataBodyLimit }, async (req, reply) => (
    runForId(req.params.id, reply, () => withRefresh(() => tracks.update(req.params.id, req.body)))
  ))

  const sendCover = async (reply: FastifyReply, read: () => ReturnType<LocalTrackService['readCover']>) => {
    const { mimeType, bytes } = await read()
    return reply.type(mimeType).header('X-Content-Type-Options', 'nosniff').send(bytes)
  }
  app.get<{ Params: { id: string } }>('/api/v1/local-tracks/:id/cover', async (req, reply) => (
    runForId(req.params.id, reply, () => sendCover(reply, () => tracks.readCover(req.params.id)))
  ))

  app.get('/api/v1/client/metadata/capabilities', clientMetadataOptions, async (_req, reply) => run(reply, async () => localTrackCapabilities()))
  // Keep the caller's Navidrome path in the JSON body, not in a logged URL.
  app.post('/api/v1/client/metadata/cover/read', clientMetadataOptions, async (req, reply) => (
    run(reply, () => sendCover(reply, () => tracks.readCoverByPath(req.body)))
  ))
  app.post('/api/v1/client/metadata/read', clientMetadataOptions, async (req, reply) => (
    run(reply, () => tracks.readByPath(req.body))
  ))
  app.patch('/api/v1/client/metadata', { ...clientMetadataOptions, bodyLimit: writeMetadataBodyLimit }, async (req, reply) => (
    run(reply, () => withRefresh(() => tracks.updateByPath(req.body)))
  ))
}

export default localTrackRoutes
