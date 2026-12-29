/** 媒体协议适配器共享 HTTP/JSON/二进制下载与 SSRF 安全守卫辅助。 */
import { resolveSafePublicUrl } from '../../web-ssrf.ts'
import type { MediaAdapterContext } from '../types.ts'

const MAX_MEDIA_BYTES = 64 * 1024 * 1024

export function joinApiPath(baseUrl: string, suffix: string): string {
  const base = baseUrl.trim().replace(/\/+$/, '')
  let path = suffix.startsWith('/') ? suffix : `/${suffix}`
  const verMatch = /\/(v\d+(?:alpha|beta)?)$/i.exec(base)
  if (verMatch) {
    const prefix = `/${verMatch[1]!.toLowerCase()}`
    if (path.toLowerCase().startsWith(`${prefix}/`)) path = path.slice(prefix.length)
  }
  return `${base}${path}`
}

export function inferExt(mimeType: string, fallback: string): string {
  const m = mimeType.toLowerCase()
  if (m.includes('png')) return 'png'
  if (m.includes('jpeg') || m.includes('jpg')) return 'jpg'
  if (m.includes('webp')) return 'webp'
  if (m.includes('mp4')) return 'mp4'
  if (m.includes('webm')) return 'webm'
  if (m.includes('mpeg') || m.includes('mp3')) return 'mp3'
  if (m.includes('wav')) return 'wav'
  if (m.includes('ogg')) return 'ogg'
  if (m.includes('flac')) return 'flac'
  return fallback
}

export async function readJsonSafe(res: Response): Promise<Record<string, unknown>> {
  const text = await res.text()
  if (!text.trim()) return {}
  try {
    const v = JSON.parse(text)
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
  } catch {
    return { rawError: text.slice(0, 400) }
  }
}

export function extractErrorMessage(res: Response, json: Record<string, unknown>): string {
  const errObj = json.error
  if (typeof errObj === 'string' && errObj.trim()) return `HTTP ${res.status}: ${errObj.trim()}`
  if (errObj && typeof errObj === 'object' && typeof (errObj as { message?: unknown }).message === 'string') {
    return `HTTP ${res.status}: ${String((errObj as { message: string }).message).trim()}`
  }
  if (typeof json.message === 'string' && json.message.trim()) return `HTTP ${res.status}: ${json.message.trim()}`
  if (typeof json.rawError === 'string' && json.rawError.trim()) return `HTTP ${res.status}: ${json.rawError.trim()}`
  return `HTTP ${res.status}`
}

export async function fetchBinaryAsset(
  rawUrl: string,
  ctx: MediaAdapterContext,
  fallbackMime: string,
): Promise<{ readonly bytes: Uint8Array; readonly mimeType: string }> {
  const parsed = new URL(rawUrl)
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`拒绝非 HTTP(S) 媒体下载协议: ${parsed.protocol}`)
  }
  if (!ctx.allowPrivateHost) await resolveSafePublicUrl(parsed.toString())
  const res = await ctx.fetchImpl(parsed.toString(), { method: 'GET', signal: ctx.signal })
  if (!res.ok) throw new Error(`下载媒体产物失败: HTTP ${res.status}`)
  const buf = new Uint8Array(await res.arrayBuffer())
  if (buf.byteLength === 0) throw new Error('下载媒体产物为空文件')
  if (buf.byteLength > MAX_MEDIA_BYTES) throw new Error(`媒体产物超过 ${MAX_MEDIA_BYTES} 字节上限`)
  const rawCt = (res.headers.get('content-type') ?? '').split(';')[0]?.trim()
  const mimeType = rawCt && !rawCt.includes('octet-stream') ? rawCt : fallbackMime
  return { bytes: buf, mimeType }
}
