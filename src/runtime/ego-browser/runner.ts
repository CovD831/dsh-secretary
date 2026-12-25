import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, lstatSync, realpathSync } from 'node:fs'
import { isIP } from 'node:net'
import { homedir } from 'node:os'
import { delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { scrubSecretsFromText } from '../connectors/vault.ts'
import { canonicalPath } from '../process-control.ts'
import { isHardRedline } from '../sandbox.ts'
import { assertSafePublicUrl, type LookupFn } from '../web-ssrf.ts'
import { EGO_RESULT_MARKER, compileEgoScript } from './script-template.ts'

export { EGO_RESULT_MARKER, compileEgoScript }
export const EGO_MAX_OUTPUT_BYTES = 24 * 1024
const EGO_SENSITIVE_UPLOAD_RE = /(?:^|\/)(?:\.git|\.github|\.dsh|\.pi|\.ssh|\.aws|\.env(?:\.[^/]+|rc)?|.*(?:secret|credential|private[_-]?key|id_rsa|id_ed25519|_ed25519).*|.*\.(?:pem|key)|connectors\/vault\.(?:key|enc))(?=$|\/)/i
const EGO_OUTPUT_FORBIDDEN_RE = /(?:^|\/)(?:\.git|\.dsh|\.pi|\.ssh|\.aws|\.env(?:\.[^/]+|rc)?)(?=$|\/)/i
const DEFAULT_TIMEOUT_MS = 30_000
const MAX_STDIO_CAPTURE_BYTES = 512 * 1024

export type EgoActionKind = 'click' | 'dblclick' | 'fill' | 'selectOption' | 'hover' | 'focus' | 'press'
export interface EgoTabInfo { readonly label?: string; readonly title?: string; readonly url?: string; readonly active?: boolean; readonly openedBy?: string; readonly isUser?: boolean }
export interface EgoElementMeta {
  readonly known: boolean; readonly tagName?: string; readonly type?: string; readonly role?: string
  readonly innerText?: string; readonly ariaLabel?: string; readonly name?: string; readonly formAction?: string
  readonly inForm?: boolean; readonly hasPasswordInput?: boolean; readonly reason?: string
}
export interface EgoScriptExecOutput { readonly stdout: string; readonly stderr: string; readonly exitCode: number | null }
export type EgoRunScriptFn = (script: string, opts: { readonly signal?: AbortSignal; readonly timeoutMs: number }) => Promise<EgoScriptExecOutput>
export interface EgoRunnerConfig {
  readonly workDir: string; readonly allowLocalhost?: boolean; readonly blockedLocalPorts?: readonly number[]
  readonly lookupFn?: LookupFn; readonly getVaultSecrets?: () => readonly string[]
  readonly runScriptImpl?: EgoRunScriptFn; readonly spawnImpl?: typeof spawn; readonly timeoutMs?: number
}
export interface EgoParsedResult {
  readonly ok: boolean; readonly spaceName?: string; readonly url?: string; readonly title?: string
  readonly tab?: string; readonly error?: string; readonly data?: Record<string, unknown>; readonly statusLine?: string
}

const sanitizeSegment = (raw: string, fallback: string): string =>
  raw.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[.-]+|[.-]+$/g, '').slice(0, 48) || fallback

export function buildEgoSpaceName(taskId: string, slug = 'default'): string {
  const safeTask = sanitizeSegment(taskId, '')
  if (!safeTask) throw new Error('ego-browser TaskSpace taskId 不能为空')
  return `dsh:${safeTask}:${sanitizeSegment(slug, 'default')}`
}

export const scrubEgoText = (raw: string, secrets: readonly string[] = []): string => scrubSecretsFromText(raw, secrets)

function truncateUtf8(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8')
  if (buf.byteLength <= maxBytes) return text
  return `${new TextDecoder('utf-8', { fatal: false }).decode(buf.subarray(0, maxBytes))}\n...[truncated to ${maxBytes} bytes]`
}

export function wrapUntrustedWebSnapshot(raw: string, secrets: readonly string[] = [], maxBytes = EGO_MAX_OUTPUT_BYTES): string {
  const clean = truncateUtf8(scrubEgoText(raw, secrets), maxBytes)
  const nonce = randomBytes(8).toString('hex')
  const escaped = clean.replace(/<(\/?untrusted_web_snapshot\b)/gi, '&lt;$1')
  return `<untrusted_web_snapshot nonce="${nonce}">\n${escaped}\n</untrusted_web_snapshot nonce="${nonce}">`
}

function isLoopbackHost(rawHost: string): boolean {
  const host = rawHost.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '')
  if (host === 'localhost' || host.endsWith('.localhost') || host === '::1' || host === '::' || host === '0.0.0.0') return true
  const kind = isIP(host)
  if (kind === 4) return host.startsWith('127.') || host === '0.0.0.0'
  if (kind === 6) return /^::ffff:(?:127\.|7f[0-9a-f]{2}:|0\.0\.0\.0$|0:0$)/i.test(host) || /^0:0:0:0:0:0:0:1$/.test(host)
  return false
}

export async function assertAllowedEgoUrl(
  rawUrl: string,
  opts: { readonly allowLocalhost?: boolean; readonly blockedLocalPorts?: readonly number[]; readonly lookupFn?: LookupFn } = {},
): Promise<URL> {
  let url: URL
  try { url = new URL(rawUrl) } catch { throw new Error(`ego-browser 拒绝非法 URL: ${rawUrl}`) }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`ego-browser 禁止协议 ${url.protocol}（仅允许 http/https）`)
  if (url.username || url.password) throw new Error('ego-browser 禁止在 URL 中嵌入账号凭据')
  const port = url.port ? Number(url.port) : (url.protocol === 'https:' ? 443 : 80)
  const loopback = isLoopbackHost(url.hostname)
  if (loopback && opts.blockedLocalPorts?.includes(port)) throw new Error(`ego-browser 硬禁止访问受保护本地端口 :${port}`)
  if (loopback && opts.allowLocalhost) return url
  return assertSafePublicUrl(rawUrl, opts.lookupFn)
}

function ensureInsideRealDir(realBase: string, realTarget: string, label: string, rawPath: string): void {
  const rel = relative(realBase, realTarget).replace(/\\/g, '/')
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) throw new Error(`ego-browser ${label}路径越出工作目录: ${rawPath}`)
}

function assertNoSymlinkEscapeInParents(targetAbs: string, realWork: string, rawPath: string): void {
  let cur = targetAbs
  for (;;) {
    let isLink = false
    try { isLink = lstatSync(cur).isSymbolicLink() } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    }
    if (isLink) {
      let resolvedTarget: string
      try { resolvedTarget = realpathSync(cur) } catch { throw new Error(`ego-browser 拒绝悬空软链路径: ${rawPath}`) }
      const rel = relative(realWork, resolvedTarget).replace(/\\/g, '/')
      if (rel.startsWith('..') || isAbsolute(rel)) throw new Error(`ego-browser 拒绝软链越界路径: ${rawPath}`)
    }
    const parent = dirname(cur)
    if (parent === cur) break
    const relParent = relative(realWork, parent).replace(/\\/g, '/')
    if (relParent.startsWith('..') || isAbsolute(relParent)) break
    cur = parent
  }
}

function resolveExistingAncestorReal(dir: string): string {
  let cur = dir
  const tail: string[] = []
  for (;;) {
    try { return join(realpathSync(cur), ...tail) } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
      const parent = dirname(cur)
      if (parent === cur) return join(cur, ...tail)
      tail.unshift(cur.slice(parent.length + (parent.endsWith('/') ? 0 : 1)))
      cur = parent
    }
  }
}

export function assertSafeUploadPath(rawPath: string, workDir: string): string {
  const realWork = realpathSync(resolve(workDir))
  const abs = resolve(realWork, rawPath)
  const st = lstatSync(abs)
  if (st.isSymbolicLink()) throw new Error(`ego-browser 拒绝上传软链文件: ${rawPath}`)
  if (!st.isFile()) throw new Error(`ego-browser 上传目标必须是普通文件: ${rawPath}`)
  const realTarget = realpathSync(abs)
  ensureInsideRealDir(realWork, realTarget, '上传', rawPath)
  const rel = relative(realWork, realTarget).replace(/\\/g, '/')
  if (EGO_SENSITIVE_UPLOAD_RE.test(rel) || EGO_SENSITIVE_UPLOAD_RE.test(rawPath.replace(/\\/g, '/'))) {
    throw new Error(`ego-browser 硬禁止上传敏感文件: ${rel}`)
  }
  const hard = isHardRedline('read', { path: realTarget }, realWork)
  if (hard) throw new Error(`ego-browser 硬红线拦截上传: ${hard}`)
  return realTarget
}

export function assertSafeOutputPath(rawPath: string, workDir: string): string {
  const realWork = realpathSync(resolve(workDir))
  const abs = resolve(realWork, rawPath)
  try {
    if (lstatSync(abs).isSymbolicLink()) throw new Error(`ego-browser 拒绝覆盖软链目标: ${rawPath}`)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }
  const canon = canonicalPath(abs)
  ensureInsideRealDir(realWork, canon, '输出', rawPath)
  assertNoSymlinkEscapeInParents(abs, realWork, rawPath)
  const parentReal = resolveExistingAncestorReal(dirname(canon))
  const relParent = relative(realWork, parentReal).replace(/\\/g, '/')
  if (relParent.startsWith('..') || isAbsolute(relParent)) throw new Error(`ego-browser 输出父目录越出工作目录: ${rawPath}`)
  const rel = relative(realWork, canon).replace(/\\/g, '/')
  if (EGO_OUTPUT_FORBIDDEN_RE.test(rel)) throw new Error(`ego-browser 禁止写入受保护目录或敏感文件: ${rel}`)
  return canon
}

export function isUserOwnedTab(tab: Partial<EgoTabInfo>): boolean {
  return tab.openedBy === 'unknown' || tab.isUser === true
    || (typeof tab.title === 'string' && /\(user\)/i.test(tab.title))
    || (typeof tab.label === 'string' && /\(user\)/i.test(tab.label))
}

function statusLineMarksTabAsUser(statusLine: string | undefined, tab: string | undefined): boolean {
  if (!statusLine || !tab) return false
  const escaped = tab.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(?:^|[:,;\\s])${escaped}\\s+(?:"[^"]*"\\s+)?\\(user\\)`, 'i').test(statusLine)
}

export function resolveEgoBinary(envPath = process.env['PATH'] ?? ''): string {
  const inPath = envPath.split(delimiter).some(d => d && existsSync(join(d, 'ego-browser')))
  if (inPath) return 'ego-browser'
  const localBin = join(homedir(), '.local', 'bin', 'ego-browser')
  return existsSync(localBin) ? localBin : 'ego-browser'
}

export function defaultRunEgoScript(
  script: string,
  opts: { readonly signal?: AbortSignal; readonly timeoutMs: number },
  spawnImpl: typeof spawn = spawn,
): Promise<EgoScriptExecOutput> {
  return new Promise((resolveRun, rejectRun) => {
    if (opts.signal?.aborted) { rejectRun(new Error('ego-browser 调用已取消')); return }
    const child: ChildProcess = spawnImpl(resolveEgoBinary(), ['nodejs'], { stdio: ['pipe', 'pipe', 'pipe'], shell: false })
    let stdout = '', stderr = '', done = false
    const finish = (fn: () => void) => {
      if (done) return; done = true; clearTimeout(timer); opts.signal?.removeEventListener('abort', onAbort); fn()
    }
    const onAbort = () => { child.kill('SIGTERM'); finish(() => rejectRun(new Error('ego-browser 调用已取消'))) }
    const timer = setTimeout(() => { child.kill('SIGTERM'); finish(() => rejectRun(new Error(`ego-browser 执行超时 (${opts.timeoutMs}ms)`))) }, opts.timeoutMs)
    timer.unref?.()
    opts.signal?.addEventListener('abort', onAbort, { once: true })
    child.stdout?.on('data', chunk => { if (stdout.length < MAX_STDIO_CAPTURE_BYTES) stdout += chunk.toString('utf8') })
    child.stderr?.on('data', chunk => { if (stderr.length < MAX_STDIO_CAPTURE_BYTES) stderr += chunk.toString('utf8') })
    child.once('error', err => finish(() => rejectRun(err)))
    child.once('close', code => finish(() => resolveRun({ stdout, stderr, exitCode: code })))
    child.stdin?.write(script, 'utf8')
    child.stdin?.end()
  })
}

export class EgoBrowserRunner {
  private readonly timeoutMs: number
  private readonly runScriptImpl: EgoRunScriptFn
  constructor(private readonly cfg: EgoRunnerConfig) {
    this.timeoutMs = cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.runScriptImpl = cfg.runScriptImpl ?? ((s, o) => defaultRunEgoScript(s, o, cfg.spawnImpl ?? spawn))
  }
  private secrets(): readonly string[] { return this.cfg.getVaultSecrets?.() ?? [] }

  async execute(op: string, payload: Record<string, unknown>, signal?: AbortSignal): Promise<EgoParsedResult> {
    const out = await this.runScriptImpl(compileEgoScript(op, payload), { signal, timeoutMs: this.timeoutMs })
    const scrubbedOut = scrubEgoText(out.stdout, this.secrets())
    const scrubbedErr = scrubEgoText(out.stderr, this.secrets())
    const lines = `${scrubbedOut}\n${scrubbedErr}`.split(/\r?\n/).filter(Boolean)
    const markerLine = [...lines].reverse().find(l => l.startsWith(EGO_RESULT_MARKER))
    const statusLine = [...lines].reverse().find(l => /^\[.*\]$/.test(l.trim()))
    if (!markerLine) throw new Error(`ego-browser 未返回结构化结果 (exit=${out.exitCode}): ${truncateUtf8(scrubbedErr || scrubbedOut, 1024)}`)
    const parsed = JSON.parse(markerLine.slice(EGO_RESULT_MARKER.length)) as EgoParsedResult
    if (!parsed.ok) throw new Error(`ego-browser 操作失败: ${scrubEgoText(parsed.error ?? 'unknown error', this.secrets())}`)
    if (op !== 'cleanup' && op !== 'finish' && statusLineMarksTabAsUser(statusLine, parsed.tab)) {
      throw new Error(`EGO_USER_TAB_FORBIDDEN: 状态行标记 ${parsed.tab} 为 (user) 用户标签页`)
    }
    return { ...parsed, ...(statusLine ? { statusLine } : {}) }
  }

  async enforceUrlSafety(spaceName: string, rawUrl: string | undefined, tab?: string, signal?: AbortSignal): Promise<URL> {
    if (!rawUrl) {
      await this.execute('reset_blank', { spaceName, ...(tab ? { tab } : {}) }, signal).catch(() => undefined)
      throw new Error('ego-browser 无法获取当前页面 URL，已切回 about:blank')
    }
    try {
      return await assertAllowedEgoUrl(rawUrl, { allowLocalhost: this.cfg.allowLocalhost, blockedLocalPorts: this.cfg.blockedLocalPorts, lookupFn: this.cfg.lookupFn })
    } catch (err) {
      await this.execute('reset_blank', { spaceName, ...(tab ? { tab } : {}) }, signal).catch(() => undefined)
      throw new Error(`ego-browser 重定向或页面 URL 违反 SSRF 规则，已切回 about:blank: ${scrubEgoText(err instanceof Error ? err.message : String(err), this.secrets())}`)
    }
  }

  formatSnapshot(raw: string): string { return wrapUntrustedWebSnapshot(raw, this.secrets(), EGO_MAX_OUTPUT_BYTES) }

  async cleanupTaskSpaces(taskId: string, signal?: AbortSignal): Promise<readonly string[]> {
    const prefix = `dsh:${sanitizeSegment(taskId, '')}:`
    if (prefix === 'dsh::') return []
    const cleaned = (await this.execute('cleanup', { prefix }, signal)).data?.cleaned
    return Array.isArray(cleaned) ? cleaned.filter((x): x is string => typeof x === 'string') : []
  }
}

export const cleanupEgoTaskSpaces = (runner: EgoBrowserRunner, taskId: string, signal?: AbortSignal) => runner.cleanupTaskSpaces(taskId, signal)
