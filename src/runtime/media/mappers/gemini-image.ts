/** P1 Gemini 生图适配：POST /v1beta/models/{model}:generateContent（严格走 x-goog-api-key 请求头，解析 inlineData）。 */
import type { MediaBlobPayload, MediaProtocolAdapter } from '../types.ts'
import { extractErrorMessage, inferExt, joinApiPath, readJsonSafe } from './helpers.ts'

export const geminiImageAdapter: MediaProtocolAdapter = {
  protocol: 'gemini-image',
  async submit(req, ctx) {
    const model = req.model.trim() || 'gemini-3.1-flash-image'
    const url = joinApiPath(req.baseUrl, `/v1beta/models/${encodeURIComponent(model)}:generateContent`)
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (req.apiKey) headers['x-goog-api-key'] = req.apiKey
    const p = req.params ?? {}
    const body = {
      contents: [{ role: 'user', parts: [{ text: req.prompt }] }],
      generationConfig: {
        responseModalities: ['IMAGE', 'TEXT'],
        ...(p.aspectRatio ? { imageConfig: { aspectRatio: String(p.aspectRatio) } } : {}),
      },
    }
    const res = await ctx.fetchImpl(url, { method: 'POST', headers, body: JSON.stringify(body), signal: ctx.signal })
    const json = await readJsonSafe(res)
    if (!res.ok) throw new Error(extractErrorMessage(res, json))

    const candidates = Array.isArray(json.candidates) ? (json.candidates as Array<Record<string, unknown>>) : []
    const blobs: MediaBlobPayload[] = []
    for (const cand of candidates) {
      const content = cand.content && typeof cand.content === 'object' ? (cand.content as { parts?: unknown }) : undefined
      const parts = Array.isArray(content?.parts) ? (content.parts as Array<Record<string, unknown>>) : []
      for (const part of parts) {
        const inline = (part.inlineData ?? part.inline_data) as { data?: unknown; mimeType?: unknown; mime_type?: unknown } | undefined
        if (inline && typeof inline.data === 'string' && inline.data.trim()) {
          const mimeType = String(inline.mimeType ?? inline.mime_type ?? 'image/png')
          blobs.push({ bytes: Buffer.from(inline.data.trim(), 'base64'), mimeType, ext: inferExt(mimeType, 'png'), title: req.prompt.slice(0, 48) })
        }
      }
    }
    if (blobs.length === 0) throw new Error('Gemini 生图响应未返回 inlineData 图像块')
    const usageMeta = json.usageMetadata && typeof json.usageMetadata === 'object' ? (json.usageMetadata as Record<string, unknown>) : undefined
    return { status: 'completed', blobs, unit: 'token', ...(usageMeta ? { rawUsage: usageMeta } : {}) }
  },
}
