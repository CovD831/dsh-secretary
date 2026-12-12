/** 本地 AES-256-GCM 加密凭据库（0600 主密钥 + 密文落盘 + 三态脱敏擦除，零第三方加密依赖）。 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { redactValue } from '../../spine/redact.ts'

interface VaultDiskFormat {
  readonly v: 1
  readonly iv: string
  readonly tag: string
  readonly data: string
}

const MIN_SCRUB_LEN = 6

export function maskSecret(secret?: string): string | undefined {
  const s = secret?.trim() ?? ''
  if (!s) return undefined
  if (s.length <= 8) return '***'
  return `${s.slice(0, 4)}***${s.slice(-4)}`
}

/** 擦除明文、URL 编码态与 Base64 态凭据并追加通用 redactValue 兜底。 */
export function scrubSecretsFromText(text: string, secrets: readonly string[]): string {
  let out = text
  for (const raw of secrets) {
    const s = raw.trim()
    if (s.length < MIN_SCRUB_LEN) continue
    const variants = new Set<string>([s, encodeURIComponent(s), Buffer.from(s, 'utf8').toString('base64')])
    for (const v of variants) {
      if (v.length >= MIN_SCRUB_LEN && out.includes(v)) out = out.split(v).join('[REDACTED_SECRET]')
    }
  }
  return String(redactValue(out).value)
}

function writePrivateAtomic(filePath: string, content: string): void {
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 })
  chmodSync(tmp, 0o600)
  renameSync(tmp, filePath)
  chmodSync(filePath, 0o600)
}

export class ConnectorVault {
  readonly dir: string
  readonly keyPath: string
  readonly dataPath: string
  private cache?: Map<string, string>

  constructor(stateDir: string, private readonly envKey?: string) {
    this.dir = join(stateDir, 'connectors')
    this.keyPath = join(this.dir, 'vault.key')
    this.dataPath = join(this.dir, 'vault.enc')
  }

  private ensureDir(): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    chmodSync(this.dir, 0o700)
  }

  private loadOrCreateKey(): Buffer {
    const fromEnv = (this.envKey ?? process.env['SECRETARY_VAULT_KEY'] ?? '').trim()
    if (fromEnv) {
      const buf = Buffer.from(fromEnv, 'base64')
      if (buf.length !== 32) throw new Error('SECRETARY_VAULT_KEY 必须为 32 字节 base64 密钥')
      return buf
    }
    this.ensureDir()
    if (existsSync(this.keyPath)) {
      const buf = Buffer.from(readFileSync(this.keyPath, 'utf8').trim(), 'base64')
      if (buf.length !== 32) throw new Error('vault.key 格式已损坏')
      return buf
    }
    const key = randomBytes(32)
    writePrivateAtomic(this.keyPath, key.toString('base64'))
    return key
  }

  private loadMap(): Map<string, string> {
    if (this.cache) return this.cache
    if (!existsSync(this.dataPath)) {
      this.cache = new Map()
      return this.cache
    }
    const key = this.loadOrCreateKey()
    const raw = JSON.parse(readFileSync(this.dataPath, 'utf8')) as VaultDiskFormat
    if (raw.v !== 1 || !raw.iv || !raw.tag || !raw.data) throw new Error('vault.enc 结构非法')
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(raw.iv, 'base64'))
    decipher.setAuthTag(Buffer.from(raw.tag, 'base64'))
    const plain = Buffer.concat([decipher.update(Buffer.from(raw.data, 'base64')), decipher.final()]).toString('utf8')
    const parsed = JSON.parse(plain) as Record<string, string>
    this.cache = new Map(Object.entries(parsed).filter(([, v]) => typeof v === 'string'))
    return this.cache
  }

  private flushMap(map: Map<string, string>): void {
    this.ensureDir()
    const key = this.loadOrCreateKey()
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', key, iv)
    const plain = JSON.stringify(Object.fromEntries(map.entries()))
    const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
    const payload: VaultDiskFormat = {
      v: 1,
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      data: enc.toString('base64'),
    }
    writePrivateAtomic(this.dataPath, JSON.stringify(payload))
  }

  get(id: string): string | undefined { return this.loadMap().get(id) }
  has(id: string): boolean { return this.loadMap().has(id) }
  listIds(): string[] { return [...this.loadMap().keys()] }
  allValues(): string[] { return [...this.loadMap().values()] }

  set(id: string, secret: string): void {
    const clean = secret.trim()
    if (!clean) throw new Error('凭据内容不能为空')
    const map = this.loadMap()
    map.set(id, clean)
    this.flushMap(map)
  }

  delete(id: string): boolean {
    const map = this.loadMap()
    if (!map.delete(id)) return false
    this.flushMap(map)
    return true
  }
}
