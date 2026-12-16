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
import {
  CONNECTOR_PRESETS, normalizeBaseUrl, type ConnectorKind, type ConnectorPresetId,
  type StoredConnectorConfig, type UpsertConnectorInput,
} from './presets.ts'
import { ConnectorVault, maskSecret, scrubSecretsFromText } from './vault.ts'

export type SpawnLike = typeof spawn
export interface ExecToolContext { readonly taskId?: string; readonly workspaceId?: string; readonly workDir?: string; readonly signal?: AbortSignal }
export interface ExecConnectorDeps { readonly vault: ConnectorVault; readonly rulings: RulingManager; readonly appender: SpineAppender; readonly now: () => Date; readonly spawnImpl?: SpawnLike }
export interface ExecOutputResult { readonly ok: boolean; readonly connectorId: string; readonly exitCode: number; readonly latencyMs: number; readonly output: string; readonly wrapped: string; readonly error?: string }

const httpErr = (statusCode: number, msg: string) => Object.assign(new Error(msg), { statusCode })
const SSH_HOST_RE = /^[a-zA-Z0-9._:-]{1,253}$/
const SSH_USER_RE = /^[a-zA-Z0-9._-]{1,64}$/
const SSH_JUMP_RE = /^[a-zA-Z0-9._@:-]{1,253}$/
const ENV_VAR_RE = /^[A-Z_][A-Z0-9_]{1,63}$/
const FORBIDDEN_ENV_VARS = new Set(['PATH', 'HOME', 'SHELL', 'IFS', 'NODE_OPTIONS'])
const SSH_DESTRUCTIVE_RE = /\b(rm|dd|mkfs|reboot|shutdown|poweroff|ufw|iptables|nft|passwd|userdel|kill\s+-9)\b/
const SSH_MUTATING_RE = /(?:>>?|\b(?:rm|dd|mkfs|reboot|shutdown|poweroff|ufw|iptables|nft|passwd|userdel|kill|mv|cp|chmod|chown|mkdir|touch|tee|apt|apt-get|yum|dnf)\b|\bsystemctl\s+(?:start|stop|restart|reload|enable|disable)\b|\bsed\s+-i\b)/
const MAX_CAP_BYTES = 32 * 1024

export function wrapUntrusted(connectorId: string, body: string): string {
  const nonce = randomBytes(6).toString('hex')
  const safe = body.replace(/\[(\/?UNTRUSTED_CONNECTOR_DATA\b)/gi, '[$1_ESCAPED')
  return `[UNTRUSTED_CONNECTOR_DATA connector=${connectorId} nonce=${nonce}]\n${safe}\n[/UNTRUSTED_CONNECTOR_DATA nonce=${nonce}]`
}

export function formatSecretMask(secret: string | undefined, kind: ConnectorKind | undefined, opts?: { readonly isSecondary?: boolean; readonly sshAuthType?: 'private_key' | 'password' }): string | undefined {
  const s = secret?.trim() ?? ''
  if (!s) return undefined
  if ((kind === 'ssh' && !opts?.isSecondary && opts?.sshAuthType !== 'password') || kind === 'tls' || s.includes('-----BEGIN')) {
    const prefix = kind === 'tls' ? (opts?.isSecondary ? 'TLS-CERT' : 'TLS-KEY') : 'SSH-KEY'
    return `${prefix} · sha256:${createHash('sha256').update(s).digest('hex').slice(0, 8)}`
  }
  return maskSecret(s)
}

export function buildStoredConnector(id: string, input: UpsertConnectorInput, existing: StoredConnectorConfig | undefined, nowIso: string): StoredConnectorConfig {
  const kind: ConnectorKind = input.kind ?? existing?.kind ?? 'http'
  if (kind !== 'http' && kind !== 'ssh' && kind !== 'token' && kind !== 'tls') throw httpErr(400, `不支持的连接器类型: ${String(kind)}`)
  const presetId: ConnectorPresetId = input.preset ?? existing?.preset ?? 'custom'
  const preset = CONNECTOR_PRESETS.find(p => p.id === presetId)
  const serviceHint = (input.serviceHint !== undefined ? input.serviceHint : existing?.serviceHint)?.trim().slice(0, 120) || undefined
  const base = { id, kind, preset: presetId, allowPrivateHost: input.allowPrivateHost ?? existing?.allowPrivateHost ?? false, readOnly: input.readOnly ?? existing?.readOnly ?? false, enabled: input.enabled ?? existing?.enabled ?? true, createdAt: existing?.createdAt ?? nowIso, updatedAt: nowIso, ...(serviceHint ? { serviceHint } : {}) }
  if (kind === 'ssh') {
    const sshHost = (input.sshHost ?? existing?.sshHost ?? '').trim()
    if (!SSH_HOST_RE.test(sshHost) || sshHost.startsWith('-')) throw httpErr(400, 'SSH 主机名非法（禁止以 - 开头或含特殊字符）')
    const sshUser = (input.sshUser ?? existing?.sshUser ?? 'root').trim()
    if (!SSH_USER_RE.test(sshUser) || sshUser.startsWith('-')) throw httpErr(400, 'SSH 用户名非法')
    const sshPort = input.sshPort ?? existing?.sshPort ?? 22
    if (!Number.isInteger(sshPort) || sshPort < 1 || sshPort > 65535) throw httpErr(400, 'SSH 端口须为 1–65535 整数')
    const sshAuthType = input.sshAuthType ?? existing?.sshAuthType ?? 'private_key'
    if (sshAuthType !== 'private_key' && sshAuthType !== 'password') throw httpErr(400, 'sshAuthType 仅支持 private_key / password')
    const sshProxyJump = (input.sshProxyJump !== undefined ? input.sshProxyJump : existing?.sshProxyJump)?.trim() || undefined
    if (sshProxyJump && (!SSH_JUMP_RE.test(sshProxyJump) || sshProxyJump.startsWith('-'))) throw httpErr(400, 'SSH ProxyJump 非法')
    return { ...base, name: (input.name?.trim() || existing?.name || `${sshUser}@${sshHost}`).slice(0, 64), baseUrl: `ssh://${sshUser}@${sshHost}:${sshPort}`, authKind: existing?.authKind ?? 'none', probePath: 'uname -sr', sshHost, sshPort, sshUser, sshAuthType, ...(sshProxyJump ? { sshProxyJump } : {}) }
  }
  if (kind === 'token') {
    const rawBase = input.baseUrl !== undefined ? input.baseUrl.trim() : (existing?.baseUrl ?? '')
    const baseUrl = rawBase && rawBase !== `vault://token/${id}` ? normalizeBaseUrl(rawBase) : `vault://token/${id}`
    const envVarName = (input.envVarName !== undefined ? input.envVarName : existing?.envVarName)?.trim() || undefined
    if (envVarName && !ENV_VAR_RE.test(envVarName)) throw httpErr(400, '环境变量名须为 2–64 位大写字母/数字/下划线')
    const tokenFormat = input.tokenFormat ?? existing?.tokenFormat ?? 'token'
    if (tokenFormat !== 'token' && tokenFormat !== 'json') throw httpErr(400, 'tokenFormat 仅支持 token / json')
    if (tokenFormat === 'json' && typeof input.secret === 'string' && input.secret.trim()) {
      try { JSON.parse(input.secret.trim()) } catch { throw httpErr(400, 'JSON 格式非法') }
    }
    return { ...base, name: (input.name?.trim() || existing?.name || serviceHint || envVarName || id).slice(0, 64), baseUrl, authKind: input.authKind ?? existing?.authKind ?? 'bearer', probePath: input.probePath?.trim() || existing?.probePath || 'vault', ...(envVarName ? { envVarName } : {}), tokenFormat }
  }
  if (kind === 'tls') return { ...base, name: (input.name?.trim() || existing?.name || serviceHint || id).slice(0, 64), baseUrl: `vault://tls/${id}`, authKind: existing?.authKind ?? 'none', probePath: 'x509' }
  const rawBase = input.baseUrl?.trim() || existing?.baseUrl || preset?.baseUrl || ''
  if (!rawBase) throw httpErr(400, '必须填写有效的 Base URL')
  const authKind = input.authKind ?? existing?.authKind ?? preset?.authKind ?? 'bearer'
  const defaultHeaders = input.defaultHeaders ?? existing?.defaultHeaders ?? preset?.defaultHeaders
  return {
    ...base, name: (input.name?.trim() || existing?.name || preset?.name || id).slice(0, 64), baseUrl: normalizeBaseUrl(rawBase), authKind,
    ...(authKind === 'header' ? { authHeaderName: input.authHeaderName?.trim() || existing?.authHeaderName || 'X-API-Key' } : {}),
    ...(authKind === 'key_secret_headers' ? { authKeyHeaderName: input.authKeyHeaderName?.trim() || existing?.authKeyHeaderName || 'X-API-Key', authSecretHeaderName: input.authSecretHeaderName?.trim() || existing?.authSecretHeaderName || 'X-API-Secret' } : {}),
    ...(authKind === 'query' ? { authQueryParam: input.authQueryParam?.trim() || existing?.authQueryParam || 'token' } : {}),
    ...(defaultHeaders ? { defaultHeaders } : {}), probePath: input.probePath?.trim() || existing?.probePath || preset?.probePath || '/',
  }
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

export async function execSshConnector(cfg: StoredConnectorConfig, vault: ConnectorVault, command: string, opts?: { readonly timeoutMs?: number; readonly signal?: AbortSignal; readonly spawnImpl?: SpawnLike }): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string; readonly latencyMs: number; readonly error?: string }> {
  const t0 = Date.now(), isPassword = cfg.sshAuthType === 'password', secret = vault.get(cfg.id), passphrase = isPassword ? undefined : vault.get(`${cfg.id}:key`)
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

export async function probeSshConnector(cfg: StoredConnectorConfig, vault: ConnectorVault, spawnImpl?: SpawnLike): Promise<{ readonly ok: boolean; readonly latencyMs: number; readonly preview?: string; readonly error?: string }> {
  const t0 = Date.now()
  try {
    const res = await execSshConnector(cfg, vault, 'uname -sr', { timeoutMs: 10_000, spawnImpl })
    const preview = (res.stdout.trim() || res.stderr.trim()).slice(0, 240)
    return { ok: res.code === 0, latencyMs: res.latencyMs, ...(preview ? { preview } : {}), ...(res.code !== 0 ? { error: res.error || `SSH 退出码 ${res.code}` } : {}) }
  } catch (err) {
    return { ok: false, latencyMs: Date.now() - t0, error: scrubSecretsFromText(err instanceof Error ? err.message : String(err), vault.allValues()) }
  }
}

export async function testNonHttpConnector(cfg: StoredConnectorConfig, vault: ConnectorVault, nowMs: number, spawnImpl?: SpawnLike): Promise<{ readonly ok: boolean; readonly latencyMs: number; readonly preview?: string; readonly error?: string }> {
  const kind = cfg.kind ?? 'http'
  if (kind === 'ssh') return probeSshConnector(cfg, vault, spawnImpl)
  if (kind === 'token') {
    const sec = vault.get(cfg.id)
    if (!sec) return { ok: false, latencyMs: 1, error: '尚未填入 Token' }
    if (cfg.tokenFormat === 'json') { try { JSON.parse(sec) } catch { return { ok: false, latencyMs: 1, error: 'JSON 凭据格式非法' } } }
    return { ok: true, latencyMs: 1, preview: '本地 AES-256-GCM 密文完整性校验通过（零外发）' }
  }
  const t0 = Date.now(), keyPem = vault.get(cfg.id), certPem = vault.get(`${cfg.id}:key`)
  if (!certPem || !keyPem) return { ok: false, latencyMs: 1, error: !certPem && !keyPem ? '尚未配置 TLS 证书与私钥' : !certPem ? '尚未配置 TLS 证书 (cert.pem)' : '尚未配置 TLS 私钥 (key.pem)' }
  try {
    const x509 = new X509Certificate(certPem), priv = createPrivateKey(keyPem)
    if (!x509.checkPrivateKey(priv)) return { ok: false, latencyMs: Date.now() - t0, error: 'TLS 证书与私钥不匹配' }
    if (!(Date.parse(x509.validTo) > nowMs)) return { ok: false, latencyMs: Date.now() - t0, error: `证书已过期（validTo=${x509.validTo}）` }
    return { ok: true, latencyMs: Date.now() - t0, preview: `匹配有效 · subject=${x509.subject} · validTo=${x509.validTo}` }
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
  let isReadonly = false
  try { assertReadonlySafeCommand(cmd, ctx.workDir || process.cwd(), { label: 'SSH 命令', statusCode: 403 }); isReadonly = !SSH_MUTATING_RE.test(cmd) } catch { isReadonly = false }
  if (cfg.readOnly && !isReadonly) throw httpErr(403, '该 SSH 安全卡已开启只读锁')
  if (!isReadonly) {
    const destructive = SSH_DESTRUCTIVE_RE.test(cmd)
    await requireGrant(deps.rulings, { grantKey: destructive ? undefined : `connector-ssh:${cfg.id}`, maxScope: destructive ? 'once' : 'persistent', toolName: `connector:${cfg.id}`, question: `SSH 安全卡「${cfg.name}」请求执行命令：${cmd.slice(0, 120)}${input.reason ? `（${input.reason}）` : ''}`, reason: destructive ? '高危破坏性 SSH 命令（仅单次确认）' : '远端 SSH 变更命令', inputSummary: `${cfg.sshUser ?? 'root'}@${cfg.sshHost ?? ''} $ ${cmd.slice(0, 120)}`, grantLabel: `SSH ${cfg.id} · 远端变更` }, ctx)
  }
  const res = await execSshConnector(cfg, deps.vault, cmd, { timeoutMs: Math.min(Math.max(input.timeoutMs ?? 15_000, 1000), 120_000), signal: ctx.signal, spawnImpl: deps.spawnImpl })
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
