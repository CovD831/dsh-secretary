/** P0 视频异步协议适配：POST /v1/videos（兼容 /v1/video/generations）+ GET 轮询下载。 */
import type { MediaBlobPayload, MediaProtocolAdapter } from '../types.ts'
import { extractErrorMessage, fetchBinaryAsset, inferExt, joinApiPath, readJsonSafe } from './helpers.ts'

const PENDING_STATES = new Set(['queued', 'in_progress', 'processing', 'pending', 'submitted', 'not_start'])
const SUCCESS_STATES = new Set(['completed', 'succeeded', 'success', 'done'])
const FAILED_STATES = new Set(['failed', 'error', 'cancelled', 'canceled', 'failure'])

async function extractVideoBlobs(
  json: Record<string, unknown>,
  fallbackTitle: string,
  ctx: Parameters<MediaProtocolAdapter['submit']>[1],
): Promise<MediaBlobPayload[]> {
  const urls = new Set<string>()
  for (const k of ['video_url', 'url', 'output']) {
    if (typeof json[k] === 'string' && json[k].trim()) urls.add(json[k].trim())
  }
  const data = Array.isArray(json.data) ? (json.data as Array<Record<string, unknown>>) : []
  const blobs: MediaBlobPayload[] = []
  for (const item of data) {
    if (typeof item.b64_json === 'string' && item.b64_json.trim()) {
      blobs.push({ bytes: Buffer.from(item.b64_json.trim(), 'base64'), mimeType: 'video/mp4', ext: 'mp4', title: fallbackTitle })
    } else if (typeof item.url === 'string' && item.url.trim()) {
      urls.add(item.url.trim())
    }
  }
  for (const u of urls) {
    const dl = await fetchBinaryAsset(u, ctx, 'video/mp4')
    blobs.push({ bytes: dl.bytes, mimeType: dl.mimeType, ext: inferExt(dl.mimeType, 'mp4'), title: fallbackTitle })
  }
  return blobs
}

export const openaiVideosAdapter: MediaProtocolAdapter = {
  protocol: 'openai-videos',
  async submit(req, ctx) {
    const p = req.params ?? {}
    const useAlt = p.compatEndpoint === 'video_generations'
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (req.apiKey) headers.authorization = `Bearer ${req.apiKey}`
    const body = {
      model: req.model, prompt: req.prompt,
      ...(p.seconds !== undefined ? { seconds: p.seconds } : {}),
      ...(typeof p.size === 'string' && p.size.trim() ? { size: p.size.trim() } : {}),
      ...(typeof p.input_reference === 'string' && p.input_reference.trim() ? { input_reference: p.input_reference.trim() } : {}),
      ...(p.metadata && typeof p.metadata === 'object' ? { metadata: p.metadata } : {}),
    }
    const rawBody = JSON.stringify(body)
    let usedPath = useAlt ? '/v1/video/generations' : '/v1/videos'
    let res = await ctx.fetchImpl(joinApiPath(req.baseUrl, usedPath), { method: 'POST', headers, body: rawBody, signal: ctx.signal })
    if (!useAlt && res.status === 404) {
      usedPath = '/v1/video/generations'
      res = await ctx.fetchImpl(joinApiPath(req.baseUrl, usedPath), { method: 'POST', headers, body: rawBody, signal: ctx.signal })
    }
    const json = await readJsonSafe(res)
    if (!res.ok) throw new Error(extractErrorMessage(res, json))
    const status = String(json.status ?? '').toLowerCase()
    const directBlobs = await extractVideoBlobs(json, req.prompt.slice(0, 48), ctx)
    if (directBlobs.length > 0 && (!status || SUCCESS_STATES.has(status))) {
      return { status: 'completed', blobs: directBlobs, unit: 'second' }
    }
    const remoteJobId = String(json.id ?? json.task_id ?? '').trim()
    if (!remoteJobId) throw new Error('生视频响应未返回任务 id 或视频产物')
    const explicitPoll = typeof json.poll_url === 'string' && json.poll_url.trim() ? json.poll_url.trim() : undefined
    const pollSuffix = usedPath === '/v1/video/generations' ? `/v1/video/generations/${encodeURIComponent(remoteJobId)}` : `/v1/videos/${encodeURIComponent(remoteJobId)}`
    return {
      status: 'pending', remoteJobId,
      pollUrl: explicitPoll ?? joinApiPath(req.baseUrl, pollSuffix),
      pollMeta: { usedPath },
    }
  },
  async poll(job, target, ctx) {
    const headers: Record<string, string> = {}
    if (target.apiKey) headers.authorization = `Bearer ${target.apiKey}`
    const pollUrl = job.pollUrl ?? joinApiPath(target.baseUrl, `/v1/videos/${encodeURIComponent(job.remoteJobId ?? '')}`)
    const res = await ctx.fetchImpl(pollUrl, { method: 'GET', headers, signal: ctx.signal })
    const json = await readJsonSafe(res)
    if (!res.ok) throw new Error(extractErrorMessage(res, json))
    const status = String(json.status ?? '').toLowerCase()
    if (FAILED_STATES.has(status)) {
      const errObj = json.error
      const msg = typeof errObj === 'string' ? errObj : (errObj && typeof errObj === 'object' && typeof (errObj as { message?: unknown }).message === 'string' ? String((errObj as { message: string }).message) : '视频生成任务失败')
      return { status: 'failed', error: msg }
    }
    if (PENDING_STATES.has(status)) {
      return { status: 'pending', ...(typeof json.progress === 'number' ? { progress: json.progress } : {}) }
    }
    const blobs = await extractVideoBlobs(json, job.prompt.slice(0, 48), ctx)
    if (blobs.length === 0) {
      if (SUCCESS_STATES.has(status)) return { status: 'failed', error: '视频任务完成但未返回下载链接' }
      return { status: 'pending' }
    }
    return { status: 'completed', blobs, unit: 'second' }
  },
}
