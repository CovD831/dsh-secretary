/** 本地 AES-256-GCM 加密凭据库（多源主密钥、指纹防降级、vault_locked 保护态与三态脱敏擦除）。 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { redactValue } from '../../spine/redact.ts'
import {
  computeKeyFingerprint, createEnvKeyProvider, createFileKeyProvider, createMacKeychainKeyProvider,
  VaultLockedError, type KeychainExecFn, type VaultKeyProvider, type VaultKeySource, type VaultLockState,
} from './vault-key-provider.ts'

export {
  computeKeyFingerprint, createMacKeychainKeyProvider, VaultLockedError,
  type KeychainExecFn, type VaultKeyProvider, type VaultKeySource, type VaultLockState,
} from './vault-key-provider.ts'

interface VaultDiskFormat {
  readonly v: 1 | 2
  readonly iv: string
  readonly tag: string
  readonly data: string
  readonly keyFingerprint?: string
  readonly keySource?: VaultKeySource
}

export interface ConnectorVaultOptions {
  readonly envKey?: string
  readonly keyProvider?: VaultKeyProvider
  readonly keychainExec?: KeychainExecFn
  readonly keychainTimeoutMs?: number
}

const MIN_SCRUB_LEN = 6

export function maskSecret(secret?: string): string | undefined {
  const s = secret?.trim() ?? ''
  if (!s) return undefined
  return s.length <= 8 ? '***' : `${s.slice(0, 4)}***${s.slice(-4)}`
}

/** 擦除明文、URL 编码态与 Base64 态凭据并追加通用 redactValue 兜底。 */
export function scrubSecretsFromText(text: string, secrets: readonly string[]): string {
  let out = text
  for (const raw of secrets) {
    const s = raw.trim()
    if (s.length < MIN_SCRUB_LEN) continue
    for (const v of new Set<string>([s, encodeURIComponent(s), Buffer.from(s, 'utf8').toString('base64')])) {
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
  readonly stateDir: string
  readonly dir: string
  readonly keyPath: string
  readonly dataPath: string
  private readonly opts: ConnectorVaultOptions
  private cache?: Map<string, string>
  private lockState: VaultLockState = { locked: false }
  private activeKey?: { readonly key: Buffer; readonly source: VaultKeySource; readonly fingerprint: string }

  constructor(stateDir: string, envKeyOrOpts?: string | ConnectorVaultOptions) {
    this.stateDir = stateDir
    this.opts = typeof envKeyOrOpts === 'string' ? { envKey: envKeyOrOpts } : (envKeyOrOpts ?? {})
    this.dir = join(stateDir, 'connectors')
    this.keyPath = join(this.dir, 'vault.key')
    this.dataPath = join(this.dir, 'vault.enc')
  }

  private ensureDir(): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    chmodSync(this.dir, 0o700)
  }

  private hasEnvKeyConfigured(): boolean {
    return Boolean((this.opts.envKey ?? process.env['SECRETARY_VAULT_KEY'] ?? '').trim())
  }

  private providerForSource(source: VaultKeySource): VaultKeyProvider {
    if (source === 'keychain') {
      return createMacKeychainKeyProvider({
        stateDir: this.stateDir,
        ...(this.opts.keychainExec ? { exec: this.opts.keychainExec } : {}),
        ...(this.opts.keychainTimeoutMs !== undefined ? { timeoutMs: this.opts.keychainTimeoutMs } : {}),
      })
    }
    if (source === 'env') return createEnvKeyProvider(this.opts.envKey)
    return createFileKeyProvider(this.keyPath, () => this.ensureDir(), writePrivateAtomic)
  }

  private enterLocked(reason: string, keySource?: VaultKeySource, expectedFingerprint?: string): never {
    this.lockState = {
      locked: true,
      reason,
      ...(keySource ? { keySource } : {}),
      ...(expectedFingerprint ? { expectedFingerprint } : {}),
    }
    throw new VaultLockedError(this.lockState)
  }

  private resolveKeyForNewVault(): { readonly key: Buffer; readonly source: VaultKeySource; readonly fingerprint: string } {
    if (this.activeKey) return this.activeKey
    const provider = this.opts.keyProvider ?? this.providerForSource(this.hasEnvKeyConfigured() ? 'env' : 'file')
    let key = provider.loadKey()
    if (!key) {
      if (provider.source === 'env') throw new Error('SECRETARY_VAULT_KEY 未配置')
      key = randomBytes(32)
      provider.saveKey?.(key)
    }
    const resolved = { key, source: provider.source, fingerprint: computeKeyFingerprint(key) }
    this.activeKey = resolved
    this.lockState = { locked: false, keySource: resolved.source, expectedFingerprint: resolved.fingerprint }
    return resolved
  }

  private loadMap(): Map<string, string> {
    if (this.lockState.locked) throw new VaultLockedError(this.lockState)
    if (this.cache) return this.cache
    if (!existsSync(this.dataPath)) {
      this.cache = new Map()
      return this.cache
    }

    let raw: VaultDiskFormat
    try {
      raw = JSON.parse(readFileSync(this.dataPath, 'utf8')) as VaultDiskFormat
    } catch (err) {
      this.enterLocked(`vault.enc 读取或解析失败: ${err instanceof Error ? err.message : String(err)}`)
    }
    if ((raw.v !== 1 && raw.v !== 2) || !raw.iv || !raw.tag || !raw.data) {
      this.enterLocked('vault.enc 结构非法，已进入 vault_locked 保护态', raw.keySource, raw.keyFingerprint)
    }

    const provider = this.opts.keyProvider ?? this.providerForSource(raw.keySource ?? (this.hasEnvKeyConfigured() ? 'env' : 'file'))
    let key: Buffer | undefined
    try {
      key = provider.loadKey()
    } catch (err) {
      this.enterLocked(err instanceof Error ? err.message : String(err), raw.keySource ?? provider.source, raw.keyFingerprint)
    }
    if (!key) {
      this.enterLocked(`未找到金库主密钥 (${raw.keySource ?? provider.source})，已进入 vault_locked 保护态（禁止跨源降级）`, raw.keySource ?? provider.source, raw.keyFingerprint)
    }

    const fp = computeKeyFingerprint(key)
    if (raw.keyFingerprint && fp !== raw.keyFingerprint) {
      this.enterLocked('金库主密钥指纹不匹配，已进入 vault_locked 保护态（禁止跨源降级）', raw.keySource ?? provider.source, raw.keyFingerprint)
    }

    try {
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(raw.iv, 'base64'))
      decipher.setAuthTag(Buffer.from(raw.tag, 'base64'))
      const plain = Buffer.concat([decipher.update(Buffer.from(raw.data, 'base64')), decipher.final()]).toString('utf8')
      const parsed = JSON.parse(plain) as Record<string, string>
      this.cache = new Map(Object.entries(parsed).filter(([, v]) => typeof v === 'string'))
      this.activeKey = { key, source: provider.source, fingerprint: fp }
      this.lockState = { locked: false, keySource: provider.source, expectedFingerprint: fp }
      return this.cache
    } catch {
      this.enterLocked('金库密文校验失败，已进入 vault_locked 保护态', raw.keySource ?? provider.source, raw.keyFingerprint)
    }
  }

  private flushMap(map: Map<string, string>): void {
    if (this.lockState.locked) throw new VaultLockedError(this.lockState)
    this.ensureDir()
    const active = this.activeKey ?? this.resolveKeyForNewVault()
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', active.key, iv)
    const plain = JSON.stringify(Object.fromEntries(map.entries()))
    const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
    const payload: VaultDiskFormat = {
      v: 1,
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      data: enc.toString('base64'),
      keyFingerprint: active.fingerprint,
      keySource: active.source,
    }
    writePrivateAtomic(this.dataPath, JSON.stringify(payload))
  }

  isLocked(): boolean { return this.getLockState().locked }

  getLockState(): VaultLockState {
    if (!this.lockState.locked && !this.cache && existsSync(this.dataPath)) {
      try { this.loadMap() } catch { /* lockState updated */ }
    }
    return { ...this.lockState }
  }

  migrateToKeychain(opts?: { readonly keepDiskBackup?: boolean }): {
    readonly migrated: boolean; readonly keyFingerprint: string; readonly backupKept: boolean; readonly backupPath?: string
  } {
    const map = this.loadMap()
    const active = this.activeKey ?? this.resolveKeyForNewVault()
    const kc = this.providerForSource('keychain')
    kc.saveKey?.(active.key)
    const readBack = kc.loadKey()
    if (!readBack || computeKeyFingerprint(readBack) !== active.fingerprint) {
      throw new Error('macOS Keychain 写入回读校验失败，已保留原密钥状态')
    }
    const keepDiskBackup = opts?.keepDiskBackup !== false
    if (keepDiskBackup) {
      this.ensureDir()
      writePrivateAtomic(this.keyPath, active.key.toString('base64'))
    }
    this.activeKey = { key: active.key, source: 'keychain', fingerprint: active.fingerprint }
    this.lockState = { locked: false, keySource: 'keychain', expectedFingerprint: active.fingerprint }
    this.flushMap(map)
    if (!keepDiskBackup) rmSync(this.keyPath, { force: true })
    return {
      migrated: true,
      keyFingerprint: active.fingerprint,
      backupKept: keepDiskBackup,
      ...(keepDiskBackup ? { backupPath: this.keyPath } : {}),
    }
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
