import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import type { FastifyBaseLogger, FastifyInstance, FastifyRequest } from 'fastify'

const catalog = [
  ['GET', '/api/v1/client/connection', '客户端', '校验 MusicHub 服务地址和 APPKEY'],
  ['GET', '/api/v1/client/download-options', '客户端', '获取下载配置与刮削整理目录选项'],
  ['GET', '/api/v1/client/sources', '客户端', '列出服务端音源及其状态、平台和音质'],
  ['POST', '/api/v1/client/lyrics', '客户端', '按平台歌曲编号读取网络歌曲歌词'],
  ['GET', '/api/v1/client/metadata/capabilities', '客户端', '查询各格式支持的元数据字段与封面能力'],
  ['POST', '/api/v1/client/metadata/read', '客户端', '按 Navidrome 文件路径读取元数据'],
  ['POST', '/api/v1/client/metadata/cover/read', '客户端', '按 Navidrome 文件路径读取内嵌封面'],
  ['PATCH', '/api/v1/client/metadata', '客户端', '按 Navidrome 文件路径保存元数据'],
  ['POST', '/api/v1/client/download', '客户端', '提交网络歌曲下载任务，缺省采用服务端下载与刮削配置'],
  ['POST', '/api/v1/client/download/batch', '客户端', '批量提交下载任务，按序号返回接受及拒绝结果'],
  ['GET', '/api/v1/status', '服务', '检查服务状态'],
  ['GET', '/api/v1/search', '搜索', '搜索指定平台歌曲'],
  ['GET', '/api/v1/search/aggregate', '搜索', '聚合搜索歌曲'],
  ['GET', '/api/v1/search/songlist', '搜索', '搜索指定平台歌单'],
  ['GET', '/api/v1/search/songlist/aggregate', '搜索', '聚合搜索歌单'],
  ['GET', '/api/v1/search/songlist/detail', '搜索', '读取网络歌单详情'],
  ['POST', '/api/v1/preview', '播放', '获取歌曲试听地址'],
  ['POST', '/api/v1/download', '下载', '提交单曲下载任务'],
  ['POST', '/api/v1/download/batch', '下载', '提交批量下载任务'],
  ['GET', '/api/v1/tasks', '任务', '列出下载任务'],
  ['GET', '/api/v1/tasks/:id', '任务', '查询单个任务'],
  ['POST', '/api/v1/tasks/:id/retry', '任务', '重试任务'],
  ['POST', '/api/v1/tasks/:id/cancel', '任务', '取消任务'],
  ['DELETE', '/api/v1/tasks/:id', '任务', '删除任务记录'],
  ['GET', '/api/v1/sources', '音源', '列出已导入的音源'],
  ['GET', '/api/v1/navidrome/songs', '曲库', '分页查询曲库歌曲'],
  ['GET', '/api/v1/navidrome/songs/:id', '曲库', '读取 Navidrome 歌曲信息'],
  ['GET', '/api/v1/navidrome/songs/:id/lyrics', '曲库', '读取 Navidrome 播放歌词'],
  ['GET', '/api/v1/navidrome/stream/:id', '曲库', '播放曲库歌曲'],
  ['GET', '/api/v1/local-tracks/:id', '曲库', '读取映射后的本地歌曲元数据'],
  ['PATCH', '/api/v1/local-tracks/:id/metadata', '曲库', '将刮削标签写回歌曲原文件'],
  ['GET', '/api/v1/sse/subscribe', '任务', '订阅实时任务事件'],
].map(([method, path, group, description]) => ({ method, path, group, description }))

const RECORD_LIMIT = 200

type Policy = {
  isKeyCall: (req: FastifyRequest) => boolean
  canViewRecords: (req: FastifyRequest) => boolean
}

/** Installed on the root instance before business routes, so one hook covers all of them. */
export function registerApiConsole<Logger extends FastifyBaseLogger>(app: FastifyInstance<Server, IncomingMessage, ServerResponse, Logger>, policy: Policy): void {
  const records: { time: string; method: string; path: string; status: number; durationMs: number }[] = []
  app.addHook('onResponse', async (req, reply) => {
    if (!policy.isKeyCall(req)) return
    const path = req.routeOptions.url
    if (!path?.startsWith('/api/v1/') || path.startsWith('/api/v1/api-console/') || path.startsWith('/api/v1/auth/')) return
    // Only the registered route template, never the requested URL, credentials, or payload.
    records.push({ time: new Date().toISOString(), method: req.method, path, status: reply.statusCode, durationMs: Math.round(reply.elapsedTime) })
    if (records.length > RECORD_LIMIT) records.shift()
  })
  app.get('/api/v1/api-console/endpoints', async () => ({ endpoints: catalog }))
  app.get('/api/v1/api-console/calls', async (req, reply) => {
    reply.header('Cache-Control', 'no-store')
    if (!policy.canViewRecords(req)) return reply.code(403).send({ error: '请使用网页会话查看调用记录' })
    return { records: records.slice().reverse(), limit: RECORD_LIMIT }
  })
}
