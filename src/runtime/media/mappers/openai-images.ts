/** P0 图像协议适配：POST /v1/images/generations（兼容 OpenAI 官方与 new-api/one-api 中转）。 */
import type { MediaBlobPayload, MediaProtocolAdapter } from '../types.ts'
import { extractErrorMessage, fetchBinaryAsset, inferExt, joinApiPath, readJsonSafe } from './helpers.ts'

export const openaiImagesAdapter: MediaProtocolAdapter = {
  protocol: 'openai-images',
  async submit(req, ctx) {
    const p = req.params ?? {}
    const url = joinApiPath(req.baseUrl, '/v1/images/generations')
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (req.apiKey) headers.authorization = `Bearer ${req.apiKey}`
    const body = {
      model: req.model,
      prompt: req.prompt,
      n: typeof p.n === 'number' && p.n > 0 ? Math.min(4, Math.floor(p.n)) : 1,
      ...(typeof p.size === 'string' && p.size.trim() ? { size: p.size.trim() } : {}),
      ...(typeof p.quality === 'string' && p.quality.trim() ? { quality: p.quality.trim() } : {}),
      ...(typeof p.response_format === 'string' && p.response_format.trim() ? { response_format: p.response_format.trim() } : {}),
    }
    const res = await ctx.fetchImpl(url, { method: 'POST', headers, body: JSON.stringify(body), signal: ctx.signal })
    const json = await readJsonSafe(res)
    if (!res.ok) throw new Error(extractErrorMessage(res, json))
    const list = Array.isArray(json.data) ? (json.data as Array<Record<string, unknown>>) : []
    const blobs: MediaBlobPayload[] = []
    for (const item of list) {
      if (typeof item.b64_json === 'string' && item.b64_json.trim()) {
        const bytes = Buffer.from(item.b64_json.trim(), 'base64')
        blobs.push({ bytes, mimeType: 'image/png', ext: 'png', title: req.prompt.slice(0, 48) })
      } else if (typeof item.url === 'string' && item.url.trim()) {
        const dl = await fetchBinaryAsset(item.url.trim(), ctx, 'image/png')
        blobs.push({ bytes: dl.bytes, mimeType: dl.mimeType, ext: inferExt(dl.mimeType, 'png'), title: req.prompt.slice(0, 48) })
      }
    }
    if (blobs.length === 0) throw new Error('生图响应未包含 b64_json 或 url')
    return { status: 'completed', blobs, unit: 'image', ...(json.usage && typeof json.usage === 'object' ? { rawUsage: json.usage as Record<string, unknown> } : {}) }
  },
}
