/** 受控桌面手眼四重安全闸：敏感窗口黑名单、危险键鼠拦截、人手鼠标熔断与不可信快照封装。 */
import { randomBytes } from 'node:crypto'
import { existsSync, lstatSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { scrubSecretsFromText } from '../connectors/vault.ts'
import { canonicalPath } from '../process-control.ts'
import { isHardRedline } from '../sandbox.ts'

export type DesktopActionKind = 'click' | 'double_click' | 'move' | 'type' | 'hotkey' | 'scroll'

export interface DesktopPoint {
  readonly x: number
  readonly y: number
}

export interface DesktopWindowContext {
  readonly frontmostApp?: string
  readonly bundleId?: string
  readonly windowTitle?: string
  readonly windowBounds?: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
  readonly cursor?: DesktopPoint
}

export interface DesktopActionInput {
  readonly kind: DesktopActionKind
  readonly x?: number
  readonly y?: number
  readonly text?: string
  readonly keys?: readonly string[]
  readonly deltaY?: number
  readonly targetLabel?: string
}

export interface DesktopCursorAnchor {
  readonly x: number
  readonly y: number
  readonly atMs: number
}

export const DESKTOP_MAX_SNAPSHOT_BYTES = 16 * 1024
export const HIGH_RISK_DESKTOP_RE = /(?:发送|提交|删除|发布|确认|转账|付款|send|submit|delete|publish|confirm|pay|checkout)/i

const SENSITIVE_APP_RE = /(?:Keychain\s*Access|钥匙串访问|1Password|Bitwarden|KeePassXC|Passwords|^密码$|SecurityAgent|CoreServicesUIAgent|UserNotificationCenter|com\.apple\.keychainaccess|com\.1password|com\.apple\.SecurityAgent|com\.apple\.Passwords)/i
const SENSITIVE_TITLE_RE = /(?:隐私与安全性|Privacy\s*&\s*Security|钥匙串|1Password|Bitwarden|支付|付款|收银台|转账|确认支付|checkout|payment|metamask|ledger\s+live|(?:^|[\s/\\])\.env(?:\b|\.)|id_rsa|id_ed25519|vault\.(?:key|enc))/i
const APPROVAL_APP_RE = /(?:Terminal|iTerm2?|Ghostty|Warp|Alacritty|kitty|WeChat|微信|Feishu|飞书|Lark|DingTalk|钉钉|Mail|邮件|Telegram|Slack|Discord)/i
const DANGEROUS_HOTKEYS = new Set(['cmd+alt+esc', 'command+option+escape', 'cmd+shift+delete', 'ctrl+alt+delete', 'cmd+q', 'command+q', 'alt+f4'])
const DESTRUCTIVE_TYPE_RE = /\b(?:rm\s+-[a-z]*r[a-z]*f|sudo\s+|mkfs|dd\s+if=|git\s+reset\s+--hard|git\s+push\s+--force|sandbox-exec)\b/i
const SECRET_PATH_TYPE_RE = /\.(?:dsh|ssh|aws)\b|vault\.(?:key|enc)/i
const FORBIDDEN_OUT_RE = /(?:^|\/)(?:\.git|\.dsh|\.pi|\.ssh|\.aws|\.env(?:\.[^/]+|rc)?)(?=$|\/)/i

export function assessDesktopWindowSafety(ctx: DesktopWindowContext): {
  readonly decision: 'allow' | 'deny' | 'unmeasured'
  readonly requiresApproval: boolean
  readonly reason?: string
} {
  const app = ctx.frontmostApp?.trim() ?? ''
  if (!app) {
    return { decision: 'unmeasured', requiresApproval: true, reason: '无法读取前台应用与窗口元数据（可能缺少辅助功能权限），按三态诚实拒绝盲操作' }
  }
  const bundle = ctx.bundleId?.trim() ?? ''
  const title = ctx.windowTitle?.trim() ?? ''
  if (SENSITIVE_APP_RE.test(app) || SENSITIVE_APP_RE.test(bundle) || SENSITIVE_TITLE_RE.test(title)) {
    return { decision: 'deny', requiresApproval: true, reason: `前台窗口命中敏感安全边界（${app}${title ? ` / ${title.slice(0, 60)}` : ''}），硬拒绝读写与操控` }
  }
  if (APPROVAL_APP_RE.test(app)) {
    return { decision: 'allow', requiresApproval: true, reason: `前台为终端或外发通讯软件（${app}），每次操作须经老板确认` }
  }
  return { decision: 'allow', requiresApproval: false }
}

function isValidCoord(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 16384
}

export function assessDesktopActionSafety(action: DesktopActionInput, workDir: string): {
  readonly decision: 'allow' | 'deny'
  readonly reason?: string
} {
  if (action.kind === 'click' || action.kind === 'double_click' || action.kind === 'move') {
    if (!isValidCoord(action.x) || !isValidCoord(action.y)) return { decision: 'deny', reason: `桌面指针动作 ${action.kind} 缺少有效屏幕坐标 (0–16384)` }
  }
  if (action.kind === 'scroll' && ((action.x !== undefined && !isValidCoord(action.x)) || (action.y !== undefined && !isValidCoord(action.y)))) {
    return { decision: 'deny', reason: '桌面滚动动作坐标超出合法范围 (0–16384)' }
  }
  if (action.kind === 'hotkey') {
    const keys = (action.keys ?? []).map(k => k.trim().toLowerCase()).filter(Boolean)
    if (keys.length === 0) return { decision: 'deny', reason: '组合键动作缺少 keys 参数' }
    const combo = keys.join('+')
    if (DANGEROUS_HOTKEYS.has(combo)) return { decision: 'deny', reason: `硬禁止危险系统热键组合: ${combo}` }
  }
  if (action.kind === 'type') {
    const text = action.text ?? ''
    if (!text || text.length > 2000) return { decision: 'deny', reason: '桌面文本输入必须为 1–2000 字符' }
    const redline = isHardRedline('bash', { command: text }, workDir)
    if (redline) return { decision: 'deny', reason: `桌面输入命中沙箱硬红线: ${redline}` }
    if (DESTRUCTIVE_TYPE_RE.test(text) || SECRET_PATH_TYPE_RE.test(text)) {
      return { decision: 'deny', reason: '硬禁止向桌面终端或窗口输入高危破坏性命令或凭据路径' }
    }
  }
  return { decision: 'allow' }
}

export function checkMouseDeadband(
  anchor: DesktopCursorAnchor | undefined,
  current: DesktopPoint | undefined,
  nowMs: number,
  deadbandPx = 28,
): { readonly tripped: boolean; readonly distancePx?: number; readonly reason?: string } {
  if (!anchor || !current || nowMs - anchor.atMs > 30_000) return { tripped: false }
  const dist = Math.hypot(current.x - anchor.x, current.y - anchor.y)
  if (dist <= deadbandPx) return { tripped: false }
  const rounded = Math.round(dist)
  return { tripped: true, distancePx: rounded, reason: `检测到人手移动物理鼠标（偏移 ${rounded}px > ${deadbandPx}px），已触发物理接管熔断` }
}

export function wrapUntrustedDesktopSnapshot(raw: string, secrets: readonly string[] = [], maxBytes = DESKTOP_MAX_SNAPSHOT_BYTES): string {
  const scrubbed = scrubSecretsFromText(raw, secrets)
  const buf = Buffer.from(scrubbed, 'utf8')
  const truncated = buf.byteLength <= maxBytes ? scrubbed : `${new TextDecoder('utf-8', { fatal: false }).decode(buf.subarray(0, maxBytes))}\n...[truncated to ${maxBytes} bytes]`
  const nonce = randomBytes(8).toString('hex')
  const escaped = truncated.replace(/<(\/?untrusted_desktop_snapshot\b)/gi, '&lt;$1')
  return `<untrusted_desktop_snapshot nonce="${nonce}">\n${escaped}\n</untrusted_desktop_snapshot nonce="${nonce}">`
}

export function assertSafeDesktopOutputPath(rawPath: string, workDir: string): string {
  const clean = rawPath.trim()
  if (!clean) throw new Error('桌面截图输出路径不能为空')
  const realBase = canonicalPath(resolve(workDir)), abs = resolve(realBase, clean), parent = dirname(abs)
  if (existsSync(abs) && lstatSync(abs).isSymbolicLink()) throw new Error(`桌面截图拒绝覆盖软链目标: ${rawPath}`)
  let realParent: string
  try { realParent = realpathSync(parent) } catch { realParent = canonicalPath(parent) }
  const relParent = relative(realBase, realParent).replace(/\\/g, '/')
  if (relParent.startsWith('..') || isAbsolute(relParent)) throw new Error(`桌面截图路径越出工作目录: ${rawPath}`)
  const rel = relative(realBase, join(realParent, clean.split(/[/\\]/).pop() ?? '')).replace(/\\/g, '/')
  if (FORBIDDEN_OUT_RE.test(rel)) throw new Error(`桌面截图禁止写入受保护目录或敏感文件: ${rel}`)
  return abs
}
