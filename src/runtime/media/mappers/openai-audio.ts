/** P0 配音同步协议适配：POST /v1/audio/speech（覆盖 OpenAI / 中转 / 本地 Qwen3-TTS 与 Kokoro 兼容服务端）。 */
import type { MediaProtocolAdapter } from '../types.ts'
import { extractErrorMessage, fetchBinaryAsset, inferExt, joinApiPath, readJsonSafe } from './helpers.ts'

export const openaiAudioAdapter: MediaProtocolAdapter = {
  protocol: 'openai-audio',
  async submit(req, ctx) {
    const p = req.params ?? {}
    const url = joinApiPath(req.baseUrl, '/v1/audio/speech')
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (req.apiKey) headers.authorization = `Bearer ${req.apiKey}`
    const format = typeof p.response_format === 'string' && p.response_format.trim() ? p.response_format.trim() : 'mp3'
    const body = {
      model: req.model,
      input: req.prompt,
      voice: typeof p.voice === 'string' && p.voice.trim() ? p.voice.trim() : 'alloy',
      response_format: format,
      ...(typeof p.speed === 'number' ? { speed: p.speed } : {}),
    }
    const res = await ctx.fetchImpl(url, { method: 'POST', headers, body: JSON.stringify(body), signal: ctx.signal })
    const ct = (res.headers.get('content-type') ?? '').toLowerCase()
    if (!res.ok) {
      const errJson = ct.includes('json') ? await readJsonSafe(res) : { rawError: (await res.text()).slice(0, 300) }
      throw new Error(extractErrorMessage(res, errJson))
    }
    if (ct.includes('application/json')) {
      const json = await readJsonSafe(res)
      if (typeof json.audio_base64 === 'string' && json.audio_base64.trim()) {
        const bytes = Buffer.from(json.audio_base64.trim(), 'base64')
        return { status: 'completed', blobs: [{ bytes, mimeType: `audio/${format}`, ext: format, title: req.prompt.slice(0, 48) }], unit: 'char' }
      }
      if (typeof json.url === 'string' && json.url.trim()) {
        const dl = await fetchBinaryAsset(json.url.trim(), ctx, `audio/${format}`)
        return { status: 'completed', blobs: [{ bytes: dl.bytes, mimeType: dl.mimeType, ext: inferExt(dl.mimeType, format), title: req.prompt.slice(0, 48) }], unit: 'char' }
      }
      throw new Error('配音 JSON 响应未包含 audio_base64 或 url')
    }
    const bytes = new Uint8Array(await res.arrayBuffer())
    if (bytes.byteLength === 0) throw new Error('配音响应返回空音频流')
    const mimeType = ct.split(';')[0]?.trim() || (format === 'mp3' ? 'audio/mpeg' : `audio/${format}`)
    return { status: 'completed', blobs: [{ bytes, mimeType, ext: inferExt(mimeType, format), title: req.prompt.slice(0, 48) }], unit: 'char' }
  },
}
