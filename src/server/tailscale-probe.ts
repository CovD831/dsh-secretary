/** 本机 Tailscale 只读状态探测与安全视图裁剪（绝不写状态、绝不透传节点密钥，严禁下载安装）。 */
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export interface TailscalePeerView {
  readonly id: string
  readonly hostName: string
  readonly dnsName?: string
  readonly ips: readonly string[]
  readonly os?: string
  readonly online: boolean
  readonly exitNodeOption?: boolean
  readonly exitNode?: boolean
  readonly active?: boolean
}

export interface TailscaleSelfView {
  readonly hostName: string
  readonly dnsName?: string
  readonly ips: readonly string[]
  readonly os?: string
}

export interface TailscaleStatusView {
  readonly cliAvailable: boolean
  readonly cliPath?: string
  readonly state: 'not_installed' | 'stopped' | 'needs_login' | 'running' | 'error'
  readonly backendState?: string
  readonly tailnetName?: string
  readonly self?: TailscaleSelfView
  readonly peers: readonly TailscalePeerView[]
  readonly error?: string
  readonly checkedAt: string
}

export type TailscaleExecImpl = (
  file: string,
  args: readonly string[],
  options: { readonly timeout: number; readonly maxBuffer: number },
) => Promise<{ readonly stdout: string; readonly stderr: string }>

const MAC_APP_BIN = '/Applications/Tailscale.app/Contents/MacOS/Tailscale'
const COMMON_BINS = [MAC_APP_BIN, '/opt/homebrew/bin/tailscale', '/usr/local/bin/tailscale', '/usr/bin/tailscale'] as const
const MAX_PEERS = 64

function sanitizeErr(raw: string): string {
  const clean = raw.replace(/\s+/g, ' ').trim()
  return clean.length > 160 ? `${clean.slice(0, 157)}...` : clean
}

function normalizeDns(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim().replace(/\.+$/, '')
  return trimmed || undefined
}

function isTailscaleCgnat(ip: string): boolean {
  const parts = ip.split('.').map(Number)
  return parts.length === 4 && parts[0] === 100 && (parts[1] ?? -1) >= 64 && (parts[1] ?? -1) <= 127
}

function sortIps(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const unique = [...new Set(raw.filter((v): v is string => typeof v === 'string' && Boolean(v.trim())).map(v => v.trim()))]
  return unique.sort((a, b) => {
    const score = (ip: string) => (isTailscaleCgnat(ip) ? 0 : !ip.includes(':') ? 1 : 2)
    return score(a) - score(b) || a.localeCompare(b)
  })
}

function mapBackendState(raw: string | undefined): TailscaleStatusView['state'] {
  if (raw === 'Running') return 'running'
  if (raw === 'NeedsLogin' || raw === 'NeedsMachineAuth') return 'needs_login'
  if (raw === 'Stopped' || raw === 'NoState') return 'stopped'
  return 'error'
}

export function resolveTailscaleBinary(explicit?: string): string | undefined {
  const envBin = explicit?.trim() || process.env['TAILSCALE_BIN']?.trim()
  if (envBin) return existsSync(envBin) ? envBin : undefined
  for (const p of COMMON_BINS) {
    if (existsSync(p)) return p
  }
  const exe = process.platform === 'win32' ? 'tailscale.exe' : 'tailscale'
  for (const dir of (process.env['PATH'] ?? '').split(delimiter)) {
    if (dir && existsSync(join(dir, exe))) return join(dir, exe)
  }
  return undefined
}

export function parseTailscaleStatusJson(raw: string, meta: { readonly cliPath?: string; readonly nowIso: string }): TailscaleStatusView {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    return {
      cliAvailable: true,
      ...(meta.cliPath ? { cliPath: meta.cliPath } : {}),
      state: 'error',
      peers: [],
      error: sanitizeErr(`Tailscale 输出解析失败：${err instanceof Error ? err.message : String(err)}`),
      checkedAt: meta.nowIso,
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      cliAvailable: true,
      ...(meta.cliPath ? { cliPath: meta.cliPath } : {}),
      state: 'error',
      peers: [],
      error: 'Tailscale status 输出结构非对象',
      checkedAt: meta.nowIso,
    }
  }
  const obj = parsed as Record<string, unknown>
  const backendState = typeof obj['BackendState'] === 'string' ? obj['BackendState'].trim() : undefined
  const state = mapBackendState(backendState)
  const tailnet = obj['CurrentTailnet'] && typeof obj['CurrentTailnet'] === 'object' ? (obj['CurrentTailnet'] as Record<string, unknown>) : undefined
  const tailnetName = typeof tailnet?.['Name'] === 'string' && tailnet['Name'].trim() ? tailnet['Name'].trim() : undefined

  const selfObj = obj['Self'] && typeof obj['Self'] === 'object' ? (obj['Self'] as Record<string, unknown>) : undefined
  const selfDns = normalizeDns(selfObj?.['DNSName'])
  const selfHost = typeof selfObj?.['HostName'] === 'string' && selfObj['HostName'].trim()
    ? selfObj['HostName'].trim()
    : (selfDns?.split('.')[0] ?? '')
  const selfView: TailscaleSelfView | undefined = selfObj && selfHost
    ? {
        hostName: selfHost,
        ...(selfDns ? { dnsName: selfDns } : {}),
        ips: sortIps(selfObj['TailscaleIPs']),
        ...(typeof selfObj['OS'] === 'string' && selfObj['OS'].trim() ? { os: selfObj['OS'].trim() } : {}),
      }
    : undefined

  const peerMap = obj['Peer'] && typeof obj['Peer'] === 'object' && !Array.isArray(obj['Peer'])
    ? (obj['Peer'] as Record<string, unknown>)
    : {}
  const peers: TailscalePeerView[] = []
  for (const [key, val] of Object.entries(peerMap)) {
    if (!val || typeof val !== 'object' || Array.isArray(val)) continue
    const p = val as Record<string, unknown>
    const dnsName = normalizeDns(p['DNSName'])
    const hostName = typeof p['HostName'] === 'string' && p['HostName'].trim()
      ? p['HostName'].trim()
      : (dnsName?.split('.')[0] ?? key.slice(0, 16))
    const ips = sortIps(p['TailscaleIPs'])
    if (!hostName || ips.length === 0) continue
    peers.push({
      id: typeof p['ID'] === 'string' && p['ID'].trim() ? p['ID'].trim() : key,
      hostName,
      ...(dnsName ? { dnsName } : {}),
      ips,
      ...(typeof p['OS'] === 'string' && p['OS'].trim() ? { os: p['OS'].trim() } : {}),
      online: p['Online'] === true,
      ...(typeof p['ExitNodeOption'] === 'boolean' ? { exitNodeOption: p['ExitNodeOption'] } : {}),
      ...(typeof p['ExitNode'] === 'boolean' ? { exitNode: p['ExitNode'] } : {}),
      ...(typeof p['Active'] === 'boolean' ? { active: p['Active'] } : {}),
    })
  }
  peers.sort((a, b) => Number(b.online) - Number(a.online) || a.hostName.localeCompare(b.hostName))

  return {
    cliAvailable: true,
    ...(meta.cliPath ? { cliPath: meta.cliPath } : {}),
    state,
    ...(backendState ? { backendState } : {}),
    ...(tailnetName ? { tailnetName } : {}),
    ...(selfView ? { self: selfView } : {}),
    peers: peers.slice(0, MAX_PEERS),
    ...(state === 'error' ? { error: sanitizeErr(`Tailscale 状态异常：${backendState || 'unknown'}`) } : {}),
    checkedAt: meta.nowIso,
  }
}

export async function probeTailscaleStatus(opts?: {
  readonly binaryPath?: string
  readonly execFileImpl?: TailscaleExecImpl
  readonly timeoutMs?: number
  readonly now?: () => Date
}): Promise<TailscaleStatusView> {
  const nowIso = (opts?.now ?? (() => new Date()))().toISOString()
  const execImpl = opts?.execFileImpl ?? ((file, args, options) => execFileAsync(file, [...args], options))
  const resolved = opts?.execFileImpl && opts.binaryPath?.trim()
    ? opts.binaryPath.trim()
    : resolveTailscaleBinary(opts?.binaryPath)
  if (!resolved) {
    return { cliAvailable: false, state: 'not_installed', peers: [], checkedAt: nowIso }
  }
  try {
    const { stdout } = await execImpl(resolved, ['status', '--json'], {
      timeout: opts?.timeoutMs ?? 2500,
      maxBuffer: 2 * 1024 * 1024,
    })
    return parseTailscaleStatusJson(stdout, { cliPath: resolved, nowIso })
  } catch (err) {
    const e = err as { stderr?: unknown; stdout?: unknown; message?: string; killed?: boolean }
    const msg = typeof e?.stderr === 'string' && e.stderr.trim()
      ? e.stderr
      : (e?.killed ? 'tailscale status 探测超时' : (e?.message ?? String(err)))
    return {
      cliAvailable: true,
      cliPath: resolved,
      state: 'error',
      peers: [],
      error: sanitizeErr(msg),
      checkedAt: nowIso,
    }
  }
}
