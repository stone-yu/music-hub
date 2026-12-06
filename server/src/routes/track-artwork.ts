import type { FastifyInstance } from 'fastify'
import sharp from 'sharp'
import { taskImageUrl } from '../core/download/task-view.js'
import { canViewApiRecords, isKeyCall } from './auth.js'

const maxBytes = 5 * 1024 * 1024
const stillImages = new Set(['jpeg', 'png', 'webp', 'gif', 'avif', 'heif'])

export async function trackArtworkRoutes(app: FastifyInstance, options: { fetchImage?: typeof fetch } = {}): Promise<void> {
  let inFlight = 0
  app.post<{ Body: { url?: unknown } }>('/api/v1/track-artwork/prepare', { bodyLimit: 4096 }, async (req, reply) => {
    reply.header('Cache-Control', 'no-store')
    if (!canViewApiRecords(req) || isKeyCall(req)) return reply.code(403).send({ error: '请在网页中选择歌曲封面。' })
    const url = typeof req.body?.url === 'string' ? taskImageUrl(req.body.url) : null
    if (!url) return reply.code(400).send({ error: '该封面地址不是受支持的音源图片。' })
    if (inFlight >= 3) return reply.code(503).send({ error: '封面处理繁忙，请稍后再试。' })
    inFlight++
    try {
      const response = await (options.fetchImage ?? fetch)(url, { redirect: 'error', signal: AbortSignal.timeout(8_000), headers: { accept: 'image/*' } })
      if (!response.ok || !response.body || Number(response.headers.get('content-length')) > maxBytes) {
        await response.body?.cancel()
        throw new Error('unavailable')
      }
      const reader = response.body.getReader()
      const chunks: Uint8Array[] = []
      let length = 0
      try {
        for (;;) {
          const chunk = await reader.read()
          if (chunk.done) break
          length += chunk.value.length
          if (length > maxBytes) { await reader.cancel(); throw new Error('oversized') }
          chunks.push(chunk.value)
        }
      } finally { reader.releaseLock() }
      const image = sharp(Buffer.concat(chunks, length), { limitInputPixels: 16_000_000, failOn: 'error' })
      const meta = await image.metadata()
      if (!meta.format || !stillImages.has(meta.format)) throw new Error('unsupported')
      const jpeg = await image.rotate().resize(1200, 1200, { fit: 'inside', withoutEnlargement: true }).flatten({ background: '#fff' }).jpeg({ quality: 90 }).toBuffer()
      if (!jpeg.length || jpeg.length > maxBytes) throw new Error('oversized')
      return { mimeType: 'image/jpeg', base64: jpeg.toString('base64') }
    } catch {
      return reply.code(422).send({ error: '无法读取或处理这张封面，请选择另一张。' })
    } finally { inFlight-- }
  })
}
