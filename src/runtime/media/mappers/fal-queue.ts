/** P1 fal.ai 异步队列适配：POST queue.fal.run/{model}（Key 鉴权）+ status_url 轮询 + response_url 产物提取。 */
import type { MediaBlobPayload, MediaKind, MediaProtocolAdapter } from '../types.ts'
import { extractErrorMessage, fetchBinaryAsset, inferExt, joinApiPath, readJsonSafe } from './helpers.ts'

async function collectFalOutputBlobs(
  json: Record<string, unknown>,
  kind: MediaKind,
  title: string,
  ctx: Parameters<MediaProtocolAdapter['submit']>[1],
): Promise<MediaBlobPayload[]> {
  const candidates: Array<{ url: string; fallbackMime: string; fallbackExt: string }> = []
  if (Array.isArray(json.images)) {
    for (const im of json.images as Array<Record<string, unknown>>) {
      if (typeof im?.url === 'string' && im.url.trim()) candidates.push({ url: im.url.trim(), fallbackMime: 'image/png', fallbackExt: 'png' })
    }
  }
  for (const [key, mime, ext] of [['image', 'image/png', 'png'], ['video', 'video/mp4', 'mp4'], ['audio', 'audio/mpeg', 'mp3'], ['audio_file', 'audio/mpeg', 'mp3']] as const) {
    const obj = json[key] as Record<string, unknown> | undefined
    if (obj && typeof obj.url === 'string' && obj.url.trim()) candidates.push({ url: obj.url.trim(), fallbackMime: mime, fallbackExt: ext })
  }
  if (candidates.length === 0 && typeof json.url === 'string' && json.url.trim()) {
    const mime = kind === 'video' ? 'video/mp4' : kind === 'audio' ? 'audio/mpeg' : 'image/png'
    candidates.push({ url: json.url.trim(), fallbackMime: mime, fallbackExt: inferExt(mime, 'bin') })
  }
  const blobs: MediaBlobPayload[] = []
  for (const c of candidates) {
    const dl = await fetchBinaryAsset(c.url, ctx, c.fallbackMime)
    blobs.push({ bytes: dl.bytes, mimeType: dl.mimeType, ext: inferExt(dl.mimeType, c.fallbackExt), title })
  }
  return blobs
}

export const falQueueAdapter: MediaProtocolAdapter = {
  protocol: 'fal-queue',
  async submit(req, ctx) {
    const base = req.baseUrl.trim().replace(/\/+$/, '') || 'https://queue.fal.run'
    const modelPath = req.model.replace(/^\/+/, '')
    const url = joinApiPath(base, `/${modelPath}`)
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (req.apiKey) headers.authorization = `Key ${req.apiKey}`
    const body = { prompt: req.prompt, ...(req.params ?? {}) }
    const res = await ctx.fetchImpl(url, { method: 'POST', headers, body: JSON.stringify(body), signal: ctx.signal })
    const json = await readJsonSafe(res)
    if (!res.ok) throw new Error(extractErrorMessage(res, json))
    const direct = await collectFalOutputBlobs(json, req.kind, req.prompt.slice(0, 48), ctx)
    if (direct.length > 0) return { status: 'completed', blobs: direct, unit: 'call' }
    const remoteJobId = String(json.request_id ?? '').trim()
    const statusUrl = typeof json.status_url === 'string' ? json.status_url.trim() : ''
    const responseUrl = typeof json.response_url === 'string' ? json.response_url.trim() : ''
    if (!remoteJobId || !statusUrl || !responseUrl) throw new Error('fal 队列响应缺少 request_id / status_url / response_url')
    return { status: 'pending', remoteJobId, pollUrl: statusUrl, pollMeta: { responseUrl } }
  },
  async poll(job, target, ctx) {
    const headers: Record<string, string> = {}
    if (target.apiKey) headers.authorization = `Key ${target.apiKey}`
    const statusUrl = job.pollUrl ?? ''
    if (!statusUrl) return { status: 'failed', error: '缺少 fal status_url' }
    const stRes = await ctx.fetchImpl(statusUrl, { method: 'GET', headers, signal: ctx.signal })
    const stJson = await readJsonSafe(stRes)
    if (!stRes.ok) throw new Error(extractErrorMessage(stRes, stJson))
    const st = String(stJson.status ?? '').toUpperCase()
    if (st === 'FAILED' || st === 'ERROR' || st === 'CANCELLED') {
      return { status: 'failed', error: String(stJson.error ?? 'fal 队列任务执行失败') }
    }
    if (st !== 'COMPLETED') return { status: 'pending' }
    const responseUrl = typeof job.pollMeta?.responseUrl === 'string' ? job.pollMeta.responseUrl : ''
    if (!responseUrl) return { status: 'failed', error: 'fal 响应缺少 response_url' }
    const outRes = await ctx.fetchImpl(responseUrl, { method: 'GET', headers, signal: ctx.signal })
    const outJson = await readJsonSafe(outRes)
    if (!outRes.ok) throw new Error(extractErrorMessage(outRes, outJson))
    const blobs = await collectFalOutputBlobs(outJson, job.kind, job.prompt.slice(0, 48), ctx)
    if (blobs.length === 0) return { status: 'failed', error: 'fal 队列完成但未提取到产物' }
    return { status: 'completed', blobs, unit: job.kind === 'audio' ? 'minute' : 'call' }
  },
}
