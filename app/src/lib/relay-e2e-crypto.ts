/** 前端 E2EE 隧道底层 WebCrypto 辅助与帧编解码（P-256 ECDH、HKDF-SHA256、AES-256-GCM IV）。 */

export const RELAY_E2E_PROTOCOL = 'dsh-relay-e2e/v1'
export const CHUNK_BYTES = 256 * 1024
export const C2S_PREFIX = new Uint8Array([0x43, 0x32, 0x53, 0x00])
export const S2C_PREFIX = new Uint8Array([0x53, 0x32, 0x43, 0x00])
export const enc = new TextEncoder()
export const dec = new TextDecoder()
export const toAb = (u: Uint8Array): ArrayBuffer => u.buffer.slice(u.byteOffset, u.byteOffset + u.byteLength) as ArrayBuffer

export function getSubtle(): SubtleCrypto {
  const s = globalThis.crypto?.subtle
  if (!s) throw new Error('当前运行环境缺少 WebCrypto SubtleCrypto 支持')
  return s
}

export function b64uEncode(bytes: Uint8Array): string {
  let bin = ''
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

export function b64uDecode(s: string): Uint8Array {
  const pad = s.length % 4 === 0 ? '' : '='.repeat(4 - (s.length % 4))
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + pad)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

export function makeAeadIv(prefix4: Uint8Array, seq: number): Uint8Array {
  const iv = new Uint8Array(12)
  iv.set(prefix4, 0)
  new DataView(iv.buffer).setBigUint64(4, BigInt(seq), false)
  return iv
}

export function buildE2eWsUrl(baseUrl: string, nodeId: string): string {
  const origin = typeof window !== 'undefined' ? window.location.origin : 'http://127.0.0.1:4330'
  const u = new URL(baseUrl || '/', origin)
  u.protocol = u.protocol === 'https:' || u.protocol === 'wss:' ? 'wss:' : 'ws:'
  return `${u.origin}/d/${encodeURIComponent(nodeId)}/api/e2e/ws`
}

export function normalizeInitHeaders(init?: RequestInit): Record<string, string> {
  const out: Record<string, string> = {}
  if (!init?.headers) return out
  new Headers(init.headers).forEach((v, k) => { out[k.toLowerCase()] = v })
  return out
}

export async function bodyToBytes(body?: BodyInit | null): Promise<Uint8Array> {
  if (body == null) return new Uint8Array(0)
  if (typeof body === 'string') return enc.encode(body)
  if (body instanceof Uint8Array) return body
  if (body instanceof ArrayBuffer) return new Uint8Array(body)
  if (ArrayBuffer.isView(body)) return new Uint8Array(body.buffer, body.byteOffset, body.byteLength)
  if (typeof Blob !== 'undefined' && body instanceof Blob) return new Uint8Array(await body.arrayBuffer())
  if (body instanceof URLSearchParams) return enc.encode(body.toString())
  return enc.encode(String(body))
}

export function toResponseHeaders(raw: Record<string, string | string[]>): Headers {
  const headers = new Headers()
  for (const [k, v] of Object.entries(raw)) {
    const lk = k.toLowerCase()
    if (lk === 'transfer-encoding' || lk === 'content-length' || lk === 'connection' || lk === 'set-cookie') continue
    const val = Array.isArray(v) ? v.join(', ') : String(v)
    try { headers.set(lk, val) } catch { /* ignore forbidden browser header */ }
  }
  return headers
}
