/** 零依赖 RFC 6238 TOTP 生成与 Base32 / otpauth URI 解析校验（纯 node:crypto）。 */
import { createHmac } from 'node:crypto'

export interface TotpCodeResult {
  readonly code: string
  readonly periodSec: number
  readonly remainingSec: number
}

type TotpAlgo = 'sha1' | 'sha256' | 'sha512'

interface ParsedTotpSpec {
  readonly cleanBase32: string
  readonly key: Buffer
  readonly periodSec: number
  readonly digits: number
  readonly algorithm: TotpAlgo
  readonly label?: string
}

const BASE32_ALPHA = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
const BASE32_RE = /^[A-Z2-7]+$/
const ALGO_MAP: Readonly<Record<string, TotpAlgo>> = { SHA1: 'sha1', SHA256: 'sha256', SHA512: 'sha512' }
const httpErr = (statusCode: number, msg: string) => Object.assign(new Error(msg), { statusCode })

function decodeBase32(raw: string): { readonly clean: string; readonly key: Buffer } {
  const clean = raw.toUpperCase().replace(/[\s-]+/g, '').replace(/=+$/g, '')
  if (!clean || !BASE32_RE.test(clean)) throw httpErr(400, 'TOTP 密钥必须是合法的 Base32 字符串')
  let bits = 0
  let value = 0
  const bytes: number[] = []
  for (let i = 0; i < clean.length; i++) {
    const idx = BASE32_ALPHA.indexOf(clean[i]!)
    if (idx < 0) throw httpErr(400, 'TOTP 密钥包含非法 Base32 字符')
    value = (value << 5) | idx
    bits += 5
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff)
      bits -= 8
    }
  }
  if (bytes.length === 0) throw httpErr(400, 'TOTP 密钥解码结果为空')
  return { clean, key: Buffer.from(bytes) }
}

function parseTotpSpec(raw: string): ParsedTotpSpec {
  const trimmed = raw.trim()
  if (!trimmed) throw httpErr(400, 'TOTP 密钥不能为空')
  if (/^otpauth:\/\//i.test(trimmed)) {
    let url: URL
    try { url = new URL(trimmed) } catch { throw httpErr(400, 'otpauth URI 格式非法') }
    if (url.protocol.toLowerCase() !== 'otpauth:' || url.hostname.toLowerCase() !== 'totp') {
      throw httpErr(400, '仅支持 otpauth://totp/ 协议 URI')
    }
    const secretParam = url.searchParams.get('secret') ?? ''
    const { clean, key } = decodeBase32(secretParam)
    const rawPeriod = url.searchParams.get('period')
    const periodSec = rawPeriod ? Number(rawPeriod) : 30
    if (!Number.isInteger(periodSec) || periodSec < 1 || periodSec > 300) throw httpErr(400, 'TOTP 周期须为 1–300 秒整数')
    const rawDigits = url.searchParams.get('digits')
    const digits = rawDigits ? Number(rawDigits) : 6
    if (!Number.isInteger(digits) || digits < 6 || digits > 8) throw httpErr(400, 'TOTP 位数仅支持 6–8 位')
    const rawAlgo = (url.searchParams.get('algorithm') ?? 'SHA1').trim().toUpperCase()
    const algorithm = ALGO_MAP[rawAlgo]
    if (!algorithm) throw httpErr(400, `不支持的 TOTP 哈希算法: ${rawAlgo}`)
    const label = url.pathname.replace(/^\/+/, '') || undefined
    return { cleanBase32: clean, key, periodSec, digits, algorithm, label }
  }
  const { clean, key } = decodeBase32(trimmed)
  return { cleanBase32: clean, key, periodSec: 30, digits: 6, algorithm: 'sha1' }
}

export function normalizeTotpSecret(raw: string): string {
  const spec = parseTotpSpec(raw)
  if (spec.periodSec === 30 && spec.digits === 6 && spec.algorithm === 'sha1') return spec.cleanBase32
  const params = new URLSearchParams({ secret: spec.cleanBase32, period: String(spec.periodSec), digits: String(spec.digits) })
  if (spec.algorithm !== 'sha1') params.set('algorithm', spec.algorithm.toUpperCase())
  return `otpauth://totp/${spec.label ?? 'entry'}?${params.toString()}`
}

export function generateTotpCode(secret: string, nowMs = Date.now()): TotpCodeResult {
  const spec = parseTotpSpec(secret)
  const epochSec = Math.floor(nowMs / 1000)
  const counter = Math.floor(epochSec / spec.periodSec)
  const counterBuf = Buffer.alloc(8)
  counterBuf.writeBigUInt64BE(BigInt(counter), 0)
  const hmac = createHmac(spec.algorithm, spec.key).update(counterBuf).digest()
  const offset = hmac[hmac.length - 1]! & 0x0f
  const bin = ((hmac[offset]! & 0x7f) << 24)
    | ((hmac[offset + 1]! & 0xff) << 16)
    | ((hmac[offset + 2]! & 0xff) << 8)
    | (hmac[offset + 3]! & 0xff)
  const code = String(bin % (10 ** spec.digits)).padStart(spec.digits, '0')
  const remainingSec = spec.periodSec - (epochSec % spec.periodSec)
  return { code, periodSec: spec.periodSec, remainingSec }
}
