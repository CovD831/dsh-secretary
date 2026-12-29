/** 金库主密钥提供器：非交互 macOS Keychain（2s 硬超时）、环境变量与 0600 文件源 + 指纹校验与锁态异常。 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

export type VaultKeySource = 'env' | 'keychain' | 'file'

export interface VaultLockState {
  readonly locked: boolean
  readonly reason?: string
  readonly keySource?: VaultKeySource
  readonly expectedFingerprint?: string
}

export interface KeychainCommandResult {
  readonly status: number | null
  readonly stdout: string
  readonly stderr: string
  readonly errorCode?: string
}

export type KeychainExecFn = (args: readonly string[], opts: { readonly timeoutMs: number }) => KeychainCommandResult

export interface VaultKeyProvider {
  readonly source: VaultKeySource
  loadKey(): Buffer | undefined
  saveKey?(key: Buffer): void
}

export class VaultLockedError extends Error {
  readonly statusCode = 503
  readonly code = 'VAULT_LOCKED'
  readonly lockState: VaultLockState

  constructor(lockState: VaultLockState) {
    super(lockState.reason ?? '金库处于锁定状态 (vault_locked)，已拒绝读写作保护')
    this.name = 'VaultLockedError'
    this.lockState = lockState
  }
}

const KEYCHAIN_SERVICE = 'com.dsh-secretary.vault'
const KEYCHAIN_MAX_TIMEOUT_MS = 2000

export function computeKeyFingerprint(key: Buffer): string {
  return createHash('sha256').update(key).digest('hex').slice(0, 16)
}

export function defaultKeychainAccount(stateDir: string): string {
  return createHash('sha256').update(resolve(stateDir)).digest('hex').slice(0, 16)
}

export function runMacSecurity(args: readonly string[], opts: { readonly timeoutMs: number }): KeychainCommandResult {
  const timeout = Math.min(Math.max(100, opts.timeoutMs), KEYCHAIN_MAX_TIMEOUT_MS)
  const res = spawnSync('/usr/bin/security', [...args], {
    encoding: 'utf8',
    timeout,
    killSignal: 'SIGKILL',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, SSH_ASKPASS: '', DISPLAY: '' },
  })
  const errCode = res.error && 'code' in res.error && typeof res.error.code === 'string' ? res.error.code : undefined
  return {
    status: res.status,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
    ...(errCode ? { errorCode: errCode } : {}),
  }
}

export function createMacKeychainKeyProvider(opts: {
  readonly stateDir: string
  readonly service?: string
  readonly account?: string
  readonly timeoutMs?: number
  readonly exec?: KeychainExecFn
}): VaultKeyProvider {
  const service = opts.service ?? KEYCHAIN_SERVICE
  const account = opts.account ?? defaultKeychainAccount(opts.stateDir)
  const timeoutMs = Math.min(Math.max(100, opts.timeoutMs ?? KEYCHAIN_MAX_TIMEOUT_MS), KEYCHAIN_MAX_TIMEOUT_MS)
  const exec = opts.exec ?? runMacSecurity
  return {
    source: 'keychain',
    loadKey() {
      const res = exec(['find-generic-password', '-s', service, '-a', account, '-w'], { timeoutMs })
      if (res.status === 44 && !res.errorCode) return undefined
      if (res.errorCode === 'ETIMEDOUT') {
        throw new Error(`macOS Keychain 读取超时 (${timeoutMs}ms，可能已锁定或需人工解锁)`)
      }
      if (res.status !== 0) {
        throw new Error(`macOS Keychain 不可达 (exit ${res.status ?? 'err'}): ${res.stderr.trim() || res.errorCode || 'unknown'}`)
      }
      const buf = Buffer.from(res.stdout.trim(), 'base64')
      if (buf.length !== 32) throw new Error('macOS Keychain 主密钥格式已损坏')
      return buf
    },
    saveKey(key: Buffer) {
      const res = exec(['add-generic-password', '-U', '-s', service, '-a', account, '-w', key.toString('base64')], { timeoutMs })
      if (res.errorCode === 'ETIMEDOUT') {
        throw new Error(`macOS Keychain 写入超时 (${timeoutMs}ms)`)
      }
      if (res.status !== 0) {
        throw new Error(`macOS Keychain 写入失败 (exit ${res.status ?? 'err'}): ${res.stderr.trim() || res.errorCode || 'unknown'}`)
      }
    },
  }
}

export function createEnvKeyProvider(envKey?: string): VaultKeyProvider {
  return {
    source: 'env',
    loadKey() {
      const raw = (envKey ?? process.env['SECRETARY_VAULT_KEY'] ?? '').trim()
      if (!raw) return undefined
      const buf = Buffer.from(raw, 'base64')
      if (buf.length !== 32) throw new Error('SECRETARY_VAULT_KEY 必须为 32 字节 base64 密钥')
      return buf
    },
  }
}

export function createFileKeyProvider(
  keyPath: string,
  ensureDir: () => void,
  writeAtomic: (path: string, content: string) => void,
): VaultKeyProvider {
  return {
    source: 'file',
    loadKey() {
      if (!existsSync(keyPath)) return undefined
      const buf = Buffer.from(readFileSync(keyPath, 'utf8').trim(), 'base64')
      if (buf.length !== 32) throw new Error('vault.key 格式已损坏')
      return buf
    },
    saveKey(key: Buffer) {
      ensureDir()
      writeAtomic(keyPath, key.toString('base64'))
    },
  }
}
