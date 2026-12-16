/** 内置 Cloudflare Tunnel 生命周期管理器：支持免配置 Quick Tunnel 与 Vault 加密托管的 Named Tunnel。 */
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import type { ConnectorVault } from '../runtime/connectors/vault.ts'
import type { StateStore } from '../storage/state-store.ts'

export interface MobileTunnelStatusView {
  readonly binaryAvailable: boolean; readonly binaryPath?: string
  readonly mode: 'off' | 'quick' | 'named'; readonly state: 'stopped' | 'starting' | 'running' | 'error'
  readonly publicOrigin?: string; readonly namedPublicOrigin?: string
  readonly hasNamedToken: boolean; readonly error?: string; readonly startedAt?: string
}
export interface TunnelConfigureInput {
  readonly mode: 'off' | 'quick' | 'named'; readonly localPort?: number
  readonly token?: string; readonly clearToken?: boolean; readonly publicOrigin?: string
}

const KV_MOBILE_TUNNEL = 'v4-mobile-tunnel'
const VAULT_CF_TOKEN_KEY = 'mobile:cf-tunnel-token'
const QUICK_URL_RE = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i
const NAMED_READY_RE = /Registered tunnel connection|Connection [a-z0-9-]+ registered/i
const ANSI_RE = /\x1b\[[0-9;]*[a-zA-Z]/g

function sanitizeTunnelErrLine(raw: string): string {
  const clean = raw
    .replace(ANSI_RE, '')
    .replace(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z\s+/, '')
    .replace(/(--token(?:=|\s+))\S+/gi, '$1[redacted]')
    .replace(/\s+/g, ' ')
    .trim()
  return clean.length > 160 ? `${clean.slice(0, 157)}...` : clean
}

function resolveBinary(explicit?: string): string | undefined {
  const envBin = explicit?.trim() || process.env['CLOUDFLARED_BIN']?.trim()
  if (envBin) return existsSync(envBin) ? envBin : undefined
  for (const p of ['/opt/homebrew/bin/cloudflared', '/usr/local/bin/cloudflared', '/usr/bin/cloudflared']) {
    if (existsSync(p)) return p
  }
  const exe = process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared'
  for (const dir of (process.env['PATH'] ?? '').split(delimiter)) {
    if (dir && existsSync(join(dir, exe))) return join(dir, exe)
  }
  return undefined
}

function normalizeHttpsOrigin(raw: string): string {
  let u: URL
  try { u = new URL(raw.trim()) } catch { throw Object.assign(new Error('固定域名格式非法，需为 https:// 开头'), { statusCode: 400 }) }
  if (u.protocol !== 'https:') throw Object.assign(new Error('固定域名必须使用 https:// 协议'), { statusCode: 400 })
  return u.origin
}

export class CloudflaredTunnelManager {
  private readonly store: StateStore
  private readonly vault: ConnectorVault
  private readonly spawnFn: typeof spawn
  private readonly explicitBin?: string
  private readonly namedWarmupMs: number
  private readonly quickRetryDelayMs: number
  private readonly quickTimeoutMs: number
  private child: ChildProcess | null = null
  private restartTimer?: ReturnType<typeof setTimeout>
  private mode: 'off' | 'quick' | 'named' = 'off'
  private state: 'stopped' | 'starting' | 'running' | 'error' = 'stopped'
  private publicOrigin?: string
  private namedPublicOrigin?: string
  private error?: string
  private startedAt?: string
  private lastLocalPort = 0
  private closed = false
  private stoppingChild = false
  private configGen = 0

  constructor(opts: {
    readonly store: StateStore; readonly vault: ConnectorVault
    readonly binaryPath?: string; readonly spawnImpl?: typeof spawn
    readonly namedWarmupMs?: number; readonly quickRetryDelayMs?: number; readonly quickTimeoutMs?: number
  }) {
    this.store = opts.store; this.vault = opts.vault
    this.spawnFn = opts.spawnImpl ?? spawn; this.explicitBin = opts.binaryPath
    this.namedWarmupMs = opts.namedWarmupMs ?? 1200; this.quickRetryDelayMs = opts.quickRetryDelayMs ?? 1500
    this.quickTimeoutMs = opts.quickTimeoutMs ?? 15_000
    const saved = this.store.getRaw<{ mode?: string; namedPublicOrigin?: string }>(KV_MOBILE_TUNNEL)
    if (saved?.namedPublicOrigin) this.namedPublicOrigin = saved.namedPublicOrigin
    if (saved?.mode === 'named') this.mode = 'named'
  }

  private getBinaryInfo(): { available: boolean; path?: string } {
    const found = resolveBinary(this.explicitBin)
    if (found) return { available: true, path: found }
    return this.spawnFn !== spawn ? { available: true, path: this.explicitBin ?? 'cloudflared' } : { available: false }
  }

  getStatus(): MobileTunnelStatusView {
    const bin = this.getBinaryInfo()
    return {
      binaryAvailable: bin.available, ...(bin.path ? { binaryPath: bin.path } : {}),
      mode: this.mode, state: this.state, hasNamedToken: this.vault.has(VAULT_CF_TOKEN_KEY),
      ...(this.publicOrigin ? { publicOrigin: this.publicOrigin } : {}),
      ...(this.namedPublicOrigin ? { namedPublicOrigin: this.namedPublicOrigin } : {}),
      ...(this.error ? { error: this.error } : {}), ...(this.startedAt ? { startedAt: this.startedAt } : {}),
    }
  }

  private persist(): void {
    this.store.setRaw(KV_MOBILE_TUNNEL, {
      mode: this.mode === 'named' ? 'named' : 'off',
      ...(this.namedPublicOrigin ? { namedPublicOrigin: this.namedPublicOrigin } : {}),
    })
  }

  private async killChild(): Promise<void> {
    if (this.restartTimer) { clearTimeout(this.restartTimer); this.restartTimer = undefined }
    const proc = this.child
    if (!proc) return
    this.stoppingChild = true; this.child = null
    await new Promise<void>(resolveKill => {
      if (proc.exitCode !== null || proc.killed) { resolveKill(); return }
      const force = setTimeout(() => { try { proc.kill('SIGKILL') } catch { /* ignore */ }; resolveKill() }, 1500)
      force.unref()
      proc.once('exit', () => { clearTimeout(force); resolveKill() })
      try { proc.kill('SIGTERM') } catch { clearTimeout(force); resolveKill() }
    })
    this.stoppingChild = false
  }

  async configure(input: TunnelConfigureInput): Promise<MobileTunnelStatusView> {
    const gen = ++this.configGen
    if (input.clearToken) this.vault.delete(VAULT_CF_TOKEN_KEY)
    if (input.token?.trim()) this.vault.set(VAULT_CF_TOKEN_KEY, input.token.trim())
    if (input.publicOrigin?.trim()) this.namedPublicOrigin = normalizeHttpsOrigin(input.publicOrigin)
    if (input.localPort) this.lastLocalPort = input.localPort

    if (input.mode === 'off') {
      this.mode = 'off'; this.state = 'stopped'; this.publicOrigin = undefined; this.error = undefined; this.startedAt = undefined
      this.persist(); await this.killChild(); return this.getStatus()
    }
    const bin = this.getBinaryInfo()
    if (!bin.available || !bin.path) {
      this.mode = input.mode; this.state = 'error'; this.publicOrigin = undefined
      this.error = '未检测到 cloudflared，请先安装（如 brew install cloudflared）'; this.persist(); return this.getStatus()
    }
    if (input.mode === 'named') {
      const token = this.vault.get(VAULT_CF_TOKEN_KEY)
      if (!token) throw Object.assign(new Error('请提供 Cloudflare Tunnel Token'), { statusCode: 400 })
      if (!this.namedPublicOrigin) throw Object.assign(new Error('请提供固定域名（https://...）'), { statusCode: 400 })
      this.mode = 'named'; this.persist()
      await this.launch(bin.path, ['tunnel', '--protocol', 'http2', '--no-autoupdate', 'run', '--token', token], 'named', this.namedPublicOrigin)
      return this.getStatus()
    }
    if (!this.lastLocalPort) throw Object.assign(new Error('缺少本地服务端口'), { statusCode: 400 })
    this.mode = 'quick'; this.persist()
    const quickArgs = ['tunnel', '--protocol', 'http2', '--no-autoupdate', '--url', `http://127.0.0.1:${this.lastLocalPort}`]
    for (let attempt = 0; attempt < 3; attempt++) {
      await this.launch(bin.path, quickArgs, 'quick')
      if (this.state !== 'error' || this.closed || this.mode !== 'quick' || this.configGen !== gen || attempt === 2) break
      await new Promise<void>(r => { const t = setTimeout(r, (attempt + 1) * this.quickRetryDelayMs); t.unref() })
      if (this.closed || this.mode !== 'quick' || this.configGen !== gen) break
    }
    return this.getStatus()
  }

  private async launch(binPath: string, args: string[], kind: 'quick' | 'named', fixedOrigin?: string): Promise<void> {
    await this.killChild()
    this.state = 'starting'; this.publicOrigin = undefined; this.error = undefined; this.startedAt = undefined
    const proc = this.spawnFn(binPath, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    this.child = proc
    await new Promise<void>(resolveStart => {
      let settled = false, lastErrLine = '', detectedQuickOrigin: string | undefined, edgeRegistered = false
      const markRunning = (origin: string) => {
        if (settled || this.child !== proc) return
        settled = true; clearTimeout(timer)
        this.state = 'running'; this.publicOrigin = origin; this.error = undefined
        this.startedAt = new Date().toISOString(); resolveStart()
      }
      const onChunk = (raw: unknown) => {
        const text = String(raw)
        for (const line of text.split(/\r?\n/)) {
          const clean = sanitizeTunnelErrLine(line)
          if (clean && (/\bERR\b|error|failed|429/i.test(clean) || !lastErrLine)) lastErrLine = clean
        }
        if (kind === 'quick') {
          const m = QUICK_URL_RE.exec(text); if (m) detectedQuickOrigin = m[0].toLowerCase()
          if (NAMED_READY_RE.test(text)) edgeRegistered = true
          if (detectedQuickOrigin && edgeRegistered) markRunning(detectedQuickOrigin)
        } else if (fixedOrigin && NAMED_READY_RE.test(text)) markRunning(fixedOrigin)
      }
      proc.stdout?.on('data', onChunk); proc.stderr?.on('data', onChunk)
      proc.once('error', err => {
        if (!settled) { settled = true; clearTimeout(timer); this.child = null; this.state = 'error'; this.error = err.message; resolveStart() }
      })
      proc.once('exit', (code, sig) => {
        if (this.child === proc) this.child = null
        if (!settled) {
          settled = true; clearTimeout(timer); this.state = 'error'
          const base = `${kind === 'named' ? 'Named Tunnel' : 'cloudflared'} 退出 (${code ?? sig ?? 'unknown'})`
          this.error = lastErrLine ? `${base}: ${lastErrLine}` : base; resolveStart()
        } else if (!this.closed && !this.stoppingChild && this.mode === kind) {
          this.state = 'starting'; if (kind === 'quick') this.publicOrigin = undefined
          this.restartTimer = setTimeout(() => {
            if (kind === 'quick' && this.lastLocalPort) void this.launch(binPath, args, 'quick')
            else if (kind === 'named' && fixedOrigin) {
              const tok = this.vault.get(VAULT_CF_TOKEN_KEY)
              if (tok) void this.launch(binPath, ['tunnel', '--protocol', 'http2', '--no-autoupdate', 'run', '--token', tok], 'named', fixedOrigin)
            }
          }, 2000)
          this.restartTimer.unref()
        }
      })
      const timer = setTimeout(() => {
        if (kind === 'named' && fixedOrigin) { markRunning(fixedOrigin); return }
        if (!settled && this.child === proc) {
          settled = true; this.state = 'error'
          this.error = detectedQuickOrigin ? '已分配 trycloudflare.com 域名但边缘节点未注册（可能 7844 端口受阻）' : `等待 trycloudflare.com 隧道超时（${Math.round(this.quickTimeoutMs / 1000)}s）`
          void this.killChild(); resolveStart()
        }
      }, kind === 'named' ? this.namedWarmupMs : this.quickTimeoutMs)
      timer.unref()
    })
  }

  async resumeIfConfigured(localPort: number): Promise<void> {
    this.lastLocalPort = localPort
    if (this.mode === 'named' && this.namedPublicOrigin && this.vault.has(VAULT_CF_TOKEN_KEY)) {
      await this.configure({ mode: 'named', localPort })
    }
  }

  async close(): Promise<void> { this.closed = true; await this.killChild() }
}
