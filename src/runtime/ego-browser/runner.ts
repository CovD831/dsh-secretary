import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { lstatSync, realpathSync } from 'node:fs'
import { isIP } from 'node:net'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { scrubSecretsFromText } from '../connectors/vault.ts'
import { canonicalPath } from '../process-control.ts'
import { isHardRedline } from '../sandbox.ts'
import { assertSafePublicUrl, type LookupFn } from '../web-ssrf.ts'

export const EGO_MAX_OUTPUT_BYTES = 24 * 1024
export const EGO_RESULT_MARKER = '__DSH_EGO_JSON__:'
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

const HELPER_SCRIPT_PRELUDE = `
const emit = (obj) => console.log(${JSON.stringify(EGO_RESULT_MARKER)} + JSON.stringify(obj));
const ensureAgentTab = async (task, preferred) => {
  const tabs = await task.tabs();
  const chosen = preferred ? tabs.find((t) => t.label === preferred) : (tabs.find((t) => t.active && t.openedBy !== "unknown") || tabs.find((t) => t.openedBy !== "unknown"));
  if (!chosen) {
    const userHit = preferred ? tabs.find((t) => t.label === preferred && t.openedBy === "unknown") : tabs.find((t) => t.openedBy === "unknown");
    if (userHit) throw new Error("EGO_USER_TAB_FORBIDDEN: 拒绝操作 (user) 用户标签页");
    return task.page(preferred || "p1");
  }
  if (chosen.openedBy === "unknown") throw new Error("EGO_USER_TAB_FORBIDDEN: 拒绝操作 (user) 用户标签页");
  return chosen.page || task.page(chosen.label);
};
const resolveSpace = async (name, createIfMissing) => {
  const entry = (await listTaskSpaces()).find((s) => s.name === name);
  if (!entry) { if (!createIfMissing) throw new Error("EGO_SPACE_NOT_FOUND: " + name); return createTaskSpace(name); }
  if (entry.ownership === "user") throw new Error("EGO_USER_SPACE_FORBIDDEN: 拒绝接管用户空间 " + name);
  if (entry.ownership === "agentDelegatedToUser") throw new Error("EGO_SPACE_IN_USER_CONTROL: 请先完成人工接力确认");
  return useTaskSpace(name);
};
const finishAgentOnly = async (t) => {
  const keep = (await t.tabs()).filter((x) => x.openedBy === "unknown").map((x) => x.label).filter(Boolean);
  await t.finish({ keep });
  return keep;
};
const inspectMeta = async (page, target) => {
  try {
    if (/^css=/i.test(target) || (/^[#.[a-zA-Z]/.test(target) && !/^(?:@|ref=|loc=|text=|xpath=)/i.test(target))) {
      const sel = target.replace(/^css=/i, "");
      const meta = await page.evaluate((s) => {
        const el = document.querySelector(s);
        if (!el) return { known: false, reason: "element_not_found" };
        const form = el.closest("form");
        const hasPw = Boolean((form || document).querySelector('input[type="password"]'));
        return { known: true, tagName: (el.tagName || "").toLowerCase(), type: (el.getAttribute("type") || "").toLowerCase(), role: (el.getAttribute("role") || "").toLowerCase(), innerText: (el.innerText || el.textContent || "").trim().slice(0, 200), ariaLabel: (el.getAttribute("aria-label") || "").trim().slice(0, 200), name: (el.getAttribute("name") || "").trim().slice(0, 120), formAction: (el.getAttribute("formaction") || form?.getAttribute("action") || "").trim().slice(0, 240), inForm: Boolean(form), hasPasswordInput: hasPw };
      }, sel);
      if (meta && meta.known) return meta;
    }
    return { known: false, reason: "uninspectable_target" };
  } catch (err) { return { known: false, reason: String(err?.message || err).slice(0, 120) }; }
};`

export function compileEgoScript(op: string, payload: Record<string, unknown>): string {
  const b64 = Buffer.from(JSON.stringify({ op, ...payload }), 'utf8').toString('base64')
  return [
    `const ARGS = JSON.parse(Buffer.from("${b64}", "base64").toString("utf8"));`,
    HELPER_SCRIPT_PRELUDE,
    `try {`,
    `  if (ARGS.op === "open") { const t = await resolveSpace(ARGS.spaceName, true); const p = await ensureAgentTab(t, ARGS.tab); await p.goto(ARGS.url); emit({ ok: true, spaceName: ARGS.spaceName, url: await p.url(), title: await p.title(), tab: p.label, data: { snapshot: await p.snapshot({ scope: ARGS.scope || "viewport" }) } }); }`,
    `  else if (ARGS.op === "snapshot") { const t = await resolveSpace(ARGS.spaceName, false); const p = await ensureAgentTab(t, ARGS.tab); emit({ ok: true, spaceName: ARGS.spaceName, url: await p.url(), title: await p.title(), tab: p.label, data: { snapshot: await p.snapshot({ scope: ARGS.scope || "viewport" }) } }); }`,
    `  else if (ARGS.op === "screenshot") { const t = await resolveSpace(ARGS.spaceName, false); const p = await ensureAgentTab(t, ARGS.tab); const saved = await p.screenshot({ path: ARGS.path }); emit({ ok: true, spaceName: ARGS.spaceName, url: await p.url(), title: await p.title(), tab: p.label, data: { path: saved || ARGS.path } }); }`,
    `  else if (ARGS.op === "inspect") { const t = await resolveSpace(ARGS.spaceName, false); const p = await ensureAgentTab(t, ARGS.tab); emit({ ok: true, spaceName: ARGS.spaceName, url: await p.url(), title: await p.title(), tab: p.label, data: { meta: await inspectMeta(p, ARGS.target) } }); }`,
    `  else if (ARGS.op === "act") { const t = await resolveSpace(ARGS.spaceName, false); const p = await ensureAgentTab(t, ARGS.tab); if (ARGS.action === "click") await p.click(ARGS.target); else if (ARGS.action === "dblclick") await p.dblclick(ARGS.target); else if (ARGS.action === "fill") await p.fill(ARGS.target, ARGS.value ?? ""); else if (ARGS.action === "selectOption") await p.selectOption(ARGS.target, ARGS.value ?? ""); else if (ARGS.action === "hover") await p.hover(ARGS.target); else if (ARGS.action === "focus") await p.focus(ARGS.target); else if (ARGS.action === "press") await p.press(ARGS.target, ARGS.value ?? "Enter"); else throw new Error("UNSUPPORTED_ACTION: " + ARGS.action); emit({ ok: true, spaceName: ARGS.spaceName, url: await p.url(), title: await p.title(), tab: p.label, data: { snapshot: await p.snapshot({ scope: ARGS.scope || "viewport" }) } }); }`,
    `  else if (ARGS.op === "upload") { const t = await resolveSpace(ARGS.spaceName, false); const p = await ensureAgentTab(t, ARGS.tab); await p.setInputFiles(ARGS.target, ARGS.files); emit({ ok: true, spaceName: ARGS.spaceName, url: await p.url(), title: await p.title(), tab: p.label, data: { snapshot: await p.snapshot({ scope: ARGS.scope || "viewport" }) } }); }`,
    `  else if (ARGS.op === "handoff") { const t = await resolveSpace(ARGS.spaceName, false); await t.handOff(); emit({ ok: true, spaceName: ARGS.spaceName, data: { handedOff: true } }); }`,
    `  else if (ARGS.op === "takeover") { const e = (await listTaskSpaces()).find((s) => s.name === ARGS.spaceName); if (!e || e.ownership === "user") throw new Error("EGO_USER_SPACE_FORBIDDEN: 拒绝接管用户空间 " + ARGS.spaceName); const t = await takeOverTaskSpace(ARGS.spaceName); const p = await ensureAgentTab(t, ARGS.tab); emit({ ok: true, spaceName: ARGS.spaceName, url: await p.url(), title: await p.title(), tab: p.label, data: { snapshot: await p.snapshot({ scope: ARGS.scope || "viewport" }) } }); }`,
    `  else if (ARGS.op === "finish") { const t = await resolveSpace(ARGS.spaceName, false); const keep = await finishAgentOnly(t); emit({ ok: true, spaceName: ARGS.spaceName, data: { finished: true, keptUserTabs: keep } }); }`,
    `  else if (ARGS.op === "reset_blank") { const t = await resolveSpace(ARGS.spaceName, false); const p = await ensureAgentTab(t, ARGS.tab); await p.goto("about:blank"); emit({ ok: true, spaceName: ARGS.spaceName, url: "about:blank" }); }`,
    `  else if (ARGS.op === "cleanup") { const list = (await listTaskSpaces()).filter((s) => s.name && s.name.startsWith(ARGS.prefix) && s.ownership !== "user"); const cleaned = []; for (const s of list) { try { const t = await useTaskSpace(s.name); await finishAgentOnly(t); cleaned.push(s.name); } catch {} } emit({ ok: true, data: { cleaned } }); }`,
    `  else throw new Error("UNKNOWN_OP: " + ARGS.op);`,
    `} catch (err) { emit({ ok: false, error: String(err?.message || err) }); }`,
  ].join('\n')
}

export function defaultRunEgoScript(
  script: string,
  opts: { readonly signal?: AbortSignal; readonly timeoutMs: number },
  spawnImpl: typeof spawn = spawn,
): Promise<EgoScriptExecOutput> {
  return new Promise((resolveRun, rejectRun) => {
    if (opts.signal?.aborted) { rejectRun(new Error('ego-browser 调用已取消')); return }
    const child: ChildProcess = spawnImpl('ego-browser', ['nodejs'], { stdio: ['pipe', 'pipe', 'pipe'], shell: false })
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
    const lines = scrubbedOut.split(/\r?\n/).filter(Boolean)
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
