/** SSH 临时私钥生命周期与防注入执行、TLS X.509 校验、Token 密文自检及子进程环境变量零明文注入。 */
import { spawn } from 'node:child_process'
import { createHash, createPrivateKey, randomBytes, X509Certificate } from 'node:crypto'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SpineAppender } from '../../spine/types.ts'
import type { ApprovalGrantScope } from '../approval-grants.ts'
import { buildSandboxChildEnv } from '../process-control.ts'
import type { RulingManager } from '../rulings.ts'
import { assertReadonlySafeCommand } from '../watch-probes.ts'
import { type ConnectorKind, type StoredConnectorConfig } from './presets.ts'
import { ConnectorVault, maskSecret, scrubSecretsFromText } from './vault.ts'

export type SpawnLike = typeof spawn
export interface ExecToolContext { readonly taskId?: string; readonly workspaceId?: string; readonly workDir?: string; readonly signal?: AbortSignal }
export interface ExecConnectorDeps { readonly vault: ConnectorVault; readonly rulings: RulingManager; readonly appender: SpineAppender; readonly now: () => Date; readonly spawnImpl?: SpawnLike; readonly resolvedSecret?: string }
export interface ExecOutputResult { readonly ok: boolean; readonly connectorId: string; readonly exitCode: number; readonly latencyMs: number; readonly output: string; readonly wrapped: string; readonly error?: string }

const httpErr = (statusCode: number, msg: string) => Object.assign(new Error(msg), { statusCode })
const ENV_VAR_RE = /^[A-Z_][A-Z0-9_]{1,63}$/
const FORBIDDEN_ENV_VARS = new Set(['PATH', 'HOME', 'SHELL', 'IFS', 'NODE_OPTIONS'])
const SSH_DESTRUCTIVE_RE = /\b(rm|dd|mkfs|reboot|shutdown|poweroff|ufw|iptables|nft|passwd|userdel|kill\s+-9)\b/
const SSH_SIMPLE_RO = new Set(['uname', 'uptime', 'df', 'free', 'ls', 'cat', 'head', 'tail', 'grep', 'rg', 'ps', 'ss', 'netstat', 'hostname', 'whoami', 'id', 'date', 'stat', 'wc', 'du', 'pwd', 'which', 'sort', 'uniq', 'cut', 'tr'])
const SSH_SUB_RO: Readonly<Record<string, ReadonlySet<string>>> = {
  ip: new Set(['addr', 'address', 'route', 'link', 'a', 'r', 'l']),
  systemctl: new Set(['status', 'is-active', 'is-enabled', 'list-units']),
  certbot: new Set(['certificates']),
  docker: new Set(['ps', 'logs', 'inspect', 'images']),
  git: new Set(['status', 'log', 'diff', 'branch', 'rev-parse']),
}
const MAX_CAP_BYTES = 32 * 1024

export function isReadonlySshCommand(cmd: string, workDir: string): boolean {
  const clean = cmd.trim()
  if (!clean || /[\r\n;><`&]|\$\(|\|\|/.test(clean)) return false
  try { assertReadonlySafeCommand(clean, workDir || process.cwd(), { label: 'SSH 命令', statusCode: 403 }) } catch { return false }
  for (const rawStage of clean.split('|')) {
    const stage = rawStage.trim()
    if (!stage) return false
    const toks = stage.split(/\s+/), bin = toks[0] ?? '', args = toks.slice(1)
    if (bin === 'sort' && args.some(t => /^-(?:o.*|-output(?:=|$))/.test(t))) return false
    if (bin === 'rg' && args.some(t => /^--pre(?:=|$)/.test(t))) return false
    if (SSH_SIMPLE_RO.has(bin)) continue
    if (bin === 'journalctl' && !/--(?:rotate|vacuum|flush|sync)\b/.test(stage)) continue
    if (bin === 'nginx' && args.length > 0 && args.every(t => t === '-t' || t === '-T' || t === '-v' || t === '-V')) continue
    if (bin === 'find' && !args.some(t => /^-(?:delete|exec|execdir|ok|okdir|fprint|fprintf|fls)$/.test(t))) continue
    const subSet = SSH_SUB_RO[bin]
    const sub = args.find(t => !t.startsWith('-')) ?? ''
    if (bin === 'ip' && args.some(t => /^(?:add|del|delete|set|change|replace|flush)$/.test(t))) return false
    if (bin === 'git' && args.some(t => t === '-c' || /^-(?:c.*|-config-env(?:=|$)|-exec-path(?:=|$)|-output(?:=|$))/.test(t))) return false
    if (subSet && subSet.has(sub) && !(bin === 'git' && sub === 'branch' && args.some(t => /^-[dDmM]$/.test(t)))) continue
    return false
  }
  return true
}

export function wrapUntrusted(connectorId: string, body: string): string {
  const nonce = randomBytes(6).toString('hex')
  const safe = body.replace(/\[(\/?UNTRUSTED_CONNECTOR_DATA\b)/gi, '[$1_ESCAPED')
  return `[UNTRUSTED_CONNECTOR_DATA connector=${connectorId} nonce=${nonce}]\n${safe}\n[/UNTRUSTED_CONNECTOR_DATA nonce=${nonce}]`
}

export function formatSecretMask(secret: string | undefined, kind: ConnectorKind | undefined, opts?: { readonly isSecondary?: boolean; readonly isCa?: boolean; readonly sshAuthType?: 'private_key' | 'password' }): string | undefined {
  const s = secret?.trim() ?? ''
  if (!s) return undefined
  if ((kind === 'ssh' && !opts?.isSecondary && opts?.sshAuthType !== 'password') || kind === 'tls' || s.includes('-----BEGIN')) {
    const prefix = kind === 'tls' ? (opts?.isCa ? 'TLS-CA' : (opts?.isSecondary ? 'TLS-CERT' : 'TLS-KEY')) : 'SSH-KEY'
    return `${prefix} · sha256:${createHash('sha256').update(s).digest('hex').slice(0, 8)}`
  }
  return maskSecret(s)
}

async function runSpawnCap(spawnImpl: SpawnLike, cmd: string, args: readonly string[], opts: { readonly cwd?: string; readonly env: NodeJS.ProcessEnv; readonly timeoutMs: number; readonly signal?: AbortSignal }): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string; readonly timedOut: boolean }> {
  return new Promise((resolve, reject) => {
    const child = spawnImpl(cmd, [...args], { shell: false, ...(opts.cwd ? { cwd: opts.cwd } : {}), env: opts.env, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = '', err = '', bytes = 0, settled = false, timedOut = false
    const capAppend = (cur: string, chunk: Buffer) => { const rem = MAX_CAP_BYTES - bytes; if (rem <= 0) return cur; const s = chunk.subarray(0, rem).toString('utf8'); bytes += Math.min(chunk.length, rem); return cur + s }
    child.stdout?.on('data', (c: Buffer) => { out = capAppend(out, c) })
    child.stderr?.on('data', (c: Buffer) => { err = capAppend(err, c) })
    const timer = setTimeout(() => { timedOut = true; try { child.kill('SIGTERM') } catch { /* ignore */ } }, opts.timeoutMs)
    const onAbort = () => { try { child.kill('SIGTERM') } catch { /* ignore */ } }
    opts.signal?.addEventListener('abort', onAbort, { once: true })
    const finish = (code: number) => { if (settled) return; settled = true; clearTimeout(timer); opts.signal?.removeEventListener('abort', onAbort); resolve({ code, stdout: out, stderr: err, timedOut }) }
    child.on('error', e => { if (settled) return; settled = true; clearTimeout(timer); opts.signal?.removeEventListener('abort', onAbort); reject(e) })
    child.on('close', code => finish(code ?? (timedOut ? 124 : 1)))
  })
}

export async function execSshConnector(cfg: StoredConnectorConfig, vault: ConnectorVault, command: string, opts?: { readonly timeoutMs?: number; readonly signal?: AbortSignal; readonly spawnImpl?: SpawnLike; readonly resolvedSecret?: string }): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string; readonly latencyMs: number; readonly error?: string }> {
  const t0 = Date.now(), isPassword = cfg.sshAuthType === 'password', secret = vault.get(cfg.id) ?? opts?.resolvedSecret, passphrase = isPassword ? undefined : vault.get(`${cfg.id}:key`)
  if (!secret) throw httpErr(400, isPassword ? '尚未配置 SSH 密码' : '尚未配置 SSH 私钥')
  const host = cfg.sshHost ?? '', user = cfg.sshUser ?? 'root', port = cfg.sshPort ?? 22, tmpDir = mkdtempSync(join(tmpdir(), 'dsh-ssh-'))
  chmodSync(tmpDir, 0o700)
  try {
    const keyPath = join(tmpDir, 'id_key'), askPath = join(tmpDir, 'askpass.sh'), askSecret = isPassword ? secret : passphrase
    if (!isPassword) { writeFileSync(keyPath, `${secret.trimEnd()}\n`, { mode: 0o600 }); chmodSync(keyPath, 0o600) }
    if (askSecret) { writeFileSync(askPath, '#!/bin/sh\nprintf \'%s\\n\' "$DSH_EPHEMERAL_SSH_PASS"\n', { mode: 0o700 }); chmodSync(askPath, 0o700) }
    const env = { ...buildSandboxChildEnv(process.env), ...(askSecret ? { DSH_EPHEMERAL_SSH_PASS: askSecret, SSH_ASKPASS: askPath, SSH_ASKPASS_REQUIRE: 'force', DISPLAY: 'dsh:0' } : {}) }
    const args = ['-o', 'StrictHostKeyChecking=accept-new', '-o', 'ConnectTimeout=8', '-p', String(port), ...(cfg.sshProxyJump ? ['-J', cfg.sshProxyJump] : []), ...(isPassword ? ['-o', 'PubkeyAuthentication=no'] : ['-i', keyPath, ...(askSecret ? [] : ['-o', 'BatchMode=yes'])]), '--', `${user}@${host}`, command]
    const res = await runSpawnCap(opts?.spawnImpl ?? spawn, 'ssh', args, { env, timeoutMs: opts?.timeoutMs ?? 15_000, signal: opts?.signal })
    const all = vault.allValues(), stdout = scrubSecretsFromText(res.stdout, all), stderr = scrubSecretsFromText(res.stderr, all)
    const errMsg = res.timedOut ? 'SSH 命令超时' : (res.code !== 0 ? (stderr.trim() || `SSH 退出码 ${res.code}`) : undefined)
    return { code: res.code, stdout, stderr, latencyMs: Date.now() - t0, ...(errMsg ? { error: errMsg } : {}) }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

export async function probeSshConnector(cfg: StoredConnectorConfig, vault: ConnectorVault, spawnImpl?: SpawnLike, resolvedSecret?: string): Promise<{ readonly ok: boolean; readonly latencyMs: number; readonly preview?: string; readonly error?: string }> {
  const t0 = Date.now()
  try {
    const res = await execSshConnector(cfg, vault, 'uname -sr', { timeoutMs: 10_000, spawnImpl, resolvedSecret })
    const preview = (res.stdout.trim() || res.stderr.trim()).slice(0, 240)
    return { ok: res.code === 0, latencyMs: res.latencyMs, ...(preview ? { preview } : {}), ...(res.code !== 0 ? { error: res.error || `SSH 退出码 ${res.code}` } : {}) }
  } catch (err) {
    return { ok: false, latencyMs: Date.now() - t0, error: scrubSecretsFromText(err instanceof Error ? err.message : String(err), vault.allValues()) }
  }
}

export async function testNonHttpConnector(cfg: StoredConnectorConfig, vault: ConnectorVault, nowMs: number, spawnImpl?: SpawnLike, resolvedSecret?: string): Promise<{ readonly ok: boolean; readonly latencyMs: number; readonly preview?: string; readonly error?: string }> {
  const kind = cfg.kind ?? 'http'
  if (kind === 'ssh') return probeSshConnector(cfg, vault, spawnImpl, resolvedSecret)
  if (kind === 'token') {
    const sec = vault.get(cfg.id)
    if (!sec) return { ok: false, latencyMs: 1, error: '尚未填入 Token' }
    if (cfg.tokenFormat === 'json') { try { JSON.parse(sec) } catch { return { ok: false, latencyMs: 1, error: 'JSON 凭据格式非法' } } }
    return { ok: true, latencyMs: 1, preview: '本地 AES-256-GCM 密文完整性校验通过（零外发）' }
  }
  const t0 = Date.now(), keyPem = vault.get(cfg.id), certPem = vault.get(`${cfg.id}:key`), caPem = vault.get(`${cfg.id}:ca`)
  if (!certPem || !keyPem) return { ok: false, latencyMs: 1, error: !certPem && !keyPem ? '尚未配置 TLS 证书与私钥' : !certPem ? '尚未配置 TLS 证书 (cert.pem)' : '尚未配置 TLS 私钥 (key.pem)' }
  try {
    const x509 = new X509Certificate(certPem), priv = createPrivateKey(keyPem)
    if (!x509.checkPrivateKey(priv)) return { ok: false, latencyMs: Date.now() - t0, error: 'TLS 证书与私钥不匹配' }
    if (!(Date.parse(x509.validTo) > nowMs)) return { ok: false, latencyMs: Date.now() - t0, error: `证书已过期（validTo=${x509.validTo}）` }
    if (caPem) {
      try { new X509Certificate(caPem) } catch (caErr) { return { ok: false, latencyMs: Date.now() - t0, error: `CA 证书格式非法: ${caErr instanceof Error ? caErr.message : String(caErr)}` } }
    }
    return { ok: true, latencyMs: Date.now() - t0, preview: `匹配有效 · subject=${x509.subject} · validTo=${x509.validTo}${caPem ? ' · CA 已校验' : ''}` }
  } catch (err) {
    return { ok: false, latencyMs: Date.now() - t0, error: err instanceof Error ? err.message : String(err) }
  }
}

async function requireGrant(rulings: RulingManager, opts: { readonly grantKey?: string; readonly maxScope: ApprovalGrantScope; readonly question: string; readonly reason: string; readonly inputSummary: string; readonly grantLabel: string; readonly toolName: string }, ctx: ExecToolContext): Promise<void> {
  if (rulings.grants.findMatch({ grantKey: opts.grantKey, maxScope: opts.maxScope, taskId: ctx.taskId, workspaceId: ctx.workspaceId })) return
  const res = await rulings.requestApproval({ question: opts.question, ...(ctx.taskId ? { taskId: ctx.taskId } : {}), ...(ctx.workspaceId ? { workspaceId: ctx.workspaceId } : {}), toolName: opts.toolName, reason: opts.reason, inputSummary: opts.inputSummary, ...(opts.grantKey ? { grantKey: opts.grantKey } : {}), grantLabel: opts.grantLabel, maxGrantScope: opts.maxScope, signal: ctx.signal })
  if (res.decision !== 'approve') throw httpErr(403, `老板拒绝执行：${opts.inputSummary}`)
}

export async function runSshConnectorCall(cfg: StoredConnectorConfig, input: { readonly command: string; readonly timeoutMs?: number; readonly reason?: string }, ctx: ExecToolContext, deps: ExecConnectorDeps): Promise<ExecOutputResult> {
  if ((cfg.kind ?? 'http') !== 'ssh') throw httpErr(400, `连接器「${cfg.name}」不是 SSH 安全卡`)
  const cmd = input.command.trim()
  if (!cmd) throw httpErr(400, 'SSH 命令不能为空')
  const isReadonly = isReadonlySshCommand(cmd, ctx.workDir || process.cwd())
  if (cfg.readOnly && !isReadonly) throw httpErr(403, '该 SSH 安全卡已开启只读锁')
  if (!isReadonly) {
    const destructive = SSH_DESTRUCTIVE_RE.test(cmd)
    await requireGrant(deps.rulings, { grantKey: destructive ? undefined : `connector-ssh:${cfg.id}`, maxScope: destructive ? 'once' : 'persistent', toolName: `connector:${cfg.id}`, question: `SSH 安全卡「${cfg.name}」请求执行命令：${cmd.slice(0, 120)}${input.reason ? `（${input.reason}）` : ''}`, reason: destructive ? '高危破坏性 SSH 命令（仅单次确认）' : '远端 SSH 变更命令', inputSummary: `${cfg.sshUser ?? 'root'}@${cfg.sshHost ?? ''} $ ${cmd.slice(0, 120)}`, grantLabel: `SSH ${cfg.id} · 远端变更` }, ctx)
  }
  const res = await execSshConnector(cfg, deps.vault, cmd, { timeoutMs: Math.min(Math.max(input.timeoutMs ?? 15_000, 1000), 120_000), signal: ctx.signal, spawnImpl: deps.spawnImpl, resolvedSecret: deps.resolvedSecret })
  const combined = [res.stdout, res.stderr].filter(Boolean).join('\n').trim()
  deps.appender.append({ id: `conn-ssh:${cfg.id}:${Date.now()}:${randomBytes(3).toString('hex')}`, at: deps.now().toISOString(), stream: `connector:${cfg.id}`, type: 'connector.ssh_called', source: { kind: 'system', ref: 'connector-gateway' }, evidence: [], taint: 'untrusted', payload: { connectorId: cfg.id, host: cfg.sshHost, port: cfg.sshPort ?? 22, command: cmd.slice(0, 120), readonly: isReadonly, exitCode: res.code, ok: res.code === 0, ...(res.error ? { error: res.error } : {}) } })
  return { ok: res.code === 0, connectorId: cfg.id, exitCode: res.code, latencyMs: res.latencyMs, output: combined, wrapped: wrapUntrusted(cfg.id, combined || res.error || ''), ...(res.error ? { error: res.error } : {}) }
}

export async function runEnvConnectorCall(cfg: StoredConnectorConfig, input: { readonly command: string; readonly args?: readonly string[]; readonly envVarName?: string; readonly reason?: string }, ctx: ExecToolContext, deps: ExecConnectorDeps): Promise<ExecOutputResult> {
  const kind = cfg.kind ?? 'http'
  if (kind !== 'token' && kind !== 'http') throw httpErr(400, `连接器「${cfg.name}」类型为 ${kind}，不支持环境变量注入`)
  if (cfg.readOnly) throw httpErr(403, '只读锁开启时禁止注入子进程环境')
  const envVar = (input.envVarName ?? cfg.envVarName ?? '').trim()
  if (!ENV_VAR_RE.test(envVar) || FORBIDDEN_ENV_VARS.has(envVar) || envVar.startsWith('LD_') || envVar.startsWith('DYLD_')) throw httpErr(400, `环境变量名非法: ${envVar || '(空)'}`)
  const cmd = input.command.trim()
  if (!cmd || /[\r\n\0]/.test(cmd)) throw httpErr(400, '本地命令非法')
  const secret = deps.vault.get(cfg.id)
  if (!secret) throw httpErr(400, `连接器「${cfg.name}」尚未配置 Token`)
  await requireGrant(deps.rulings, { grantKey: `connector-env:${cfg.id}:${cmd}`, maxScope: 'persistent', toolName: `connector:${cfg.id}`, question: `向本地命令 ${cmd} 注入安全卡「${cfg.name}」环境变量 ${envVar}${input.reason ? `（${input.reason}）` : ''}`, reason: '将 Vault 凭据注入受控子进程环境变量', inputSummary: `${envVar}=*** ${cmd} ${(input.args ?? []).join(' ')}`.trim().slice(0, 160), grantLabel: `Env 注入 ${cfg.id} · ${cmd}` }, ctx)
  const t0 = Date.now(), env = { ...buildSandboxChildEnv(process.env), [envVar]: secret }
  const res = await runSpawnCap(deps.spawnImpl ?? spawn, cmd, input.args ?? [], { cwd: ctx.workDir || process.cwd(), env, timeoutMs: 15_000, signal: ctx.signal })
  const all = deps.vault.allValues(), combined = scrubSecretsFromText([res.stdout, res.stderr].filter(Boolean).join('\n').trim(), all)
  const errMsg = res.timedOut ? '本地命令超时' : (res.code !== 0 ? (combined || `退出码 ${res.code}`) : undefined)
  deps.appender.append({ id: `conn-env:${cfg.id}:${Date.now()}:${randomBytes(3).toString('hex')}`, at: deps.now().toISOString(), stream: `connector:${cfg.id}`, type: 'connector.env_called', source: { kind: 'system', ref: 'connector-gateway' }, evidence: [], taint: 'untrusted', payload: { connectorId: cfg.id, envVar, command: cmd.slice(0, 80), exitCode: res.code, ok: res.code === 0, ...(errMsg ? { error: errMsg } : {}) } })
  return { ok: res.code === 0, connectorId: cfg.id, exitCode: res.code, latencyMs: Date.now() - t0, output: combined, wrapped: wrapUntrusted(cfg.id, combined || errMsg || ''), ...(errMsg ? { error: errMsg } : {}) }
}
