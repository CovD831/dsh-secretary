/** 工具调用风险分类、不可豁免硬红线与跨沙箱外部不可逆写命令守卫。 */
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { classifyCapabilityCommand } from './capabilities.ts'
import { isSafeLoopbackGatewayCurl } from './curl-loopback-lexer.ts'
import { canonicalPath } from './process-control.ts'

export const SAFE_READ_TOOLS = new Set(['read', 'grep', 'find', 'ls', 'read_image', 'web_search', 'web_fetch', 'connector_list', 'connector_read'])
export const CONNECTOR_TOOLS = new Set(['connector_list', 'connector_read', 'connector_call'])
export const FILE_WRITE_TOOLS = new Set(['write', 'edit'])
export const SHELL_TOOLS = new Set(['bash', 'powershell'])

const HARD_REDLINE_PATH_RE = /(?:^|\/)(?:\.dsh|\.pi|\.ssh|\.aws|\.env(?:\.[^/]+|rc)?|id_(?:rsa|ed25519|ecdsa)|[^/]+_ed25519|connectors\/vault\.(?:key|enc))(?=$|\/)/i
const SAFE_ENV_TEMPLATE_RE = /(?:^|\/)\.env(?:\.[A-Za-z0-9_-]+)*\.(?:example|sample|template)$/i
const ENV_SHELL_TOKEN_RE = /(?:^|[\s"'=/>(<;|&])(\.env(?:rc|(?:\.[a-zA-Z0-9_-]+)*))(?=$|[\s"';|&>)'/])/gi
const hasUnsafeEnvShellToken = (cmd: string): boolean => [...cmd.matchAll(ENV_SHELL_TOKEN_RE)].some(m => !SAFE_ENV_TEMPLATE_RE.test(m[1]!))
const EGO_PATH_RE = /(?:\.local\/share\/ego\b|ego\s+lite\.app\b|com\.citrolabs\.ego\.)/i
const EGO_SHELL_RE = /(?:\bego-browser\b|ego[\s\\]+lite\.app|\.local\/share\/ego\b|com\.citrolabs\.ego\.)/i
const DESKTOP_SHELL_RE = /\b(?:deskdive|cliclick|ydotool|xdotool)\b/i
const PROTECTED_PATH_RE = /(?:^|\/)(?:\.git|\.github|\.dsh|\.pi|\.ssh|\.env(?:\.[^/]+|rc)?|.*(?:secret|credential|private[_-]?key|id_rsa|id_ed25519|_ed25519).*|.*\.(?:pem|key))(?=$|\/)/i

const PUBLISH_CMD_RE = /\b(?:npm|pnpm|yarn|bun|cargo|poetry|vsce|ovsx)\s+publish\b/i
const DRY_RUN_FLAG_RE = /(?:^|\s)--dry-run(?=$|\s|=)(?:=["']?([^\s"']*)["']?|\s+(?:"([^"]*)"|'([^']*)'|(false|0|no|off|true|1|yes|on)(?=$|\s)))?/gi
const DRY_RUN_NEGATE_RE = /(?:^|\s)--no-dry-run(?=$|\s|=)|\bnpm_config_dry_run\s*=\s*(?!["']?(?:true|1|yes|on)["']?(?=$|\s))/i
function hasTruthyDryRunFlag(seg: string): boolean {
  if (DRY_RUN_NEGATE_RE.test(seg)) return false
  const termIdx = seg.search(/(?:^|\s)--(?:\s|$)/)
  const optionPart = termIdx >= 0 ? seg.slice(0, termIdx) : seg
  const matches = [...optionPart.matchAll(DRY_RUN_FLAG_RE)]
  if (matches.length === 0) return false
  return matches.every(m => {
    const val = (m[1] ?? m[2] ?? m[3] ?? m[4])?.toLowerCase()
    return val === undefined || val === 'true' || val === '1' || val === 'yes' || val === 'on'
  })
}
const HARM_SHELL_PATTERNS: readonly [RegExp, string][] = [
  [/\bgit\s+(?:push|send-email)\b/i, '外部推送 git push/send-email'],
  [/\brm\s+-[a-zA-Z]*r[a-zA-Z]*f\b|\brm\s+-[a-zA-Z]*f[a-zA-Z]*r\b/i, '破坏性删除 rm -rf'],
  [/\bgit\s+(?:reset\s+--hard|clean\s+-[a-zA-Z]*f)/i, '破坏性覆写工作树'],
  [/(?:~|\$HOME)\/\.(?:dsh|pi|ssh|aws)\b/, '触碰宿主敏感配置目录'],
  [/\bcurl\b[^\n;&|]*(?:^|\s)-(?:[A-Za-z0-9]*[dFT](?=\s|$|@|=|\w)|[A-Za-z0-9]*X\s*(?:POST|PUT|PATCH|DELETE|post|put|patch|delete)\b)/, '外部网络写请求 curl'],
  [/\bcurl\b[^\n;&|]*--(?:json|form(?:-string)?|upload-file|data(?:-(?:raw|binary|urlencode|ascii))?|request(?:=|\s+)(?:POST|PUT|PATCH|DELETE))\b/i, '外部网络写请求 curl'],
  [/\bwget\b[^\n;&|]*--(?:post-(?:data|file)|body-(?:data|file)|method(?:=|\s+)(?:POST|PUT|PATCH|DELETE))\b/i, '外部网络写请求 wget'],
  [/\b(?:twine\s+upload|gem\s+push|dotnet\s+nuget\s+push)\b/i, '外部制品发布 upload/push'],
  [/\b(?:docker|podman|helm)\s+push\b/i, '外部镜像/Chart 推送 push'],
  [/\bkubectl\s+(?:apply|delete|patch|replace|edit|scale|rollout|autoscale|drain|cordon|uncordon|taint)\b/i, '集群资源变更 kubectl'],
  [/\bhelm\s+(?:install|upgrade|uninstall|delete|rollback)\b/i, '集群发布变更 helm'],
  [/\b(?:terraform|tofu)\s+(?:apply|destroy|import|state\s+(?:rm|mv|push))\b/i, '基础设施变更 terraform/tofu'],
  [/\bsudo\b/, '提权命令 sudo'],
  [/\b(?:osascript|sandbox-exec)\b/i, '疑似绕过沙箱执行'],
]

export interface ToolRiskAssessment { readonly risk: 'safe' | 'ask' | 'hard-redline'; readonly rawScore: number; readonly reason?: string }
const isRec = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === 'object' && !Array.isArray(v))
function extractPathArg(input: unknown): string | undefined {
  if (!isRec(input)) return undefined
  for (const key of ['path', 'file_path', 'filePath', 'target']) if (typeof input[key] === 'string' && input[key].trim()) return input[key].trim()
  return undefined
}
function extractCommandArg(input: unknown): string {
  if (!isRec(input)) return ''
  for (const key of ['command', 'cmd', 'script']) if (typeof input[key] === 'string' && input[key].trim()) return input[key].replace(/\\\r?\n/g, ' ').trim()
  return ''
}
function isSameOrInsideDir(baseDir: string, targetPath: string): boolean {
  if (!baseDir) return false
  const rel = relative(canonicalPath(baseDir), canonicalPath(targetPath)).replace(/\\/g, '/')
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}
function isInsideDir(baseDir: string, targetPath: string): boolean {
  if (!baseDir) return false
  const rel = relative(canonicalPath(baseDir), canonicalPath(targetPath)).replace(/\\/g, '/')
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

function checkSensitivePath(raw: string, workDir: string, allowEnvTemplate = false): string | undefined {
  const expanded = raw === '~' ? homedir() : raw.startsWith('~/') ? join(homedir(), raw.slice(2)) : raw
  const abs = resolve(workDir || '.', expanded)
  const canonAbs = canonicalPath(abs).replace(/\\/g, '/')
  const slashRaw = raw.replace(/\\/g, '/')
  const rel = workDir ? relative(canonicalPath(workDir), canonAbs).replace(/\\/g, '/') : '..'
  const isSafeTemplate = allowEnvTemplate && (SAFE_ENV_TEMPLATE_RE.test(rel) || SAFE_ENV_TEMPLATE_RE.test(slashRaw))
  if (!isSafeTemplate && (HARD_REDLINE_PATH_RE.test(rel) || HARD_REDLINE_PATH_RE.test(slashRaw))) return `触碰不可豁免硬红线路径: ${raw}（安全红线严禁重试或换工具绕道探测敏感凭据文件；仅示例模板 .env.example/.env.sample/.env.template 允许只读，请勿再次访问并直接汇报）`
  if (EGO_PATH_RE.test(slashRaw) || EGO_PATH_RE.test(canonAbs)) return `禁止在 Worker 沙箱内访问 ego-browser / Ego Lite 路径: ${raw}`
  for (const sensitive of ['.dsh', '.pi', '.ssh', '.aws']) {
    const relS = relative(canonicalPath(join(homedir(), sensitive)), canonAbs).replace(/\\/g, '/')
    if (relS === '' || (!relS.startsWith('..') && !isAbsolute(relS))) return `禁止触碰敏感宿主目录 ~/${sensitive}: ${raw}`
  }
  return undefined
}

function matchHarmShellCommand(cmd: string): string | undefined {
  const segments = cmd.split(/(?:&&|\|\||[;&|\n])+/).map(s => s.trim()).filter(Boolean)
  const loopbackGatewayCurlOk = isSafeLoopbackGatewayCurl(cmd)
  for (const seg of segments) {
    for (const [pattern, label] of HARM_SHELL_PATTERNS) {
      if (pattern.test(seg)) {
        if (label.startsWith('外部网络写请求 ') && loopbackGatewayCurlOk) continue
        return label
      }
    }
    if (PUBLISH_CMD_RE.test(seg) && !hasTruthyDryRunFlag(seg)) return '外部包仓库发布 publish'
  }
  return undefined
}

/** 校验不可豁免硬红线（即使 full-trust 也拒绝无审批直通）。 */
export function isHardRedline(toolName: string, input: unknown, workDir: string): string | undefined {
  if (CONNECTOR_TOOLS.has(toolName)) return undefined
  if (FILE_WRITE_TOOLS.has(toolName)) {
    const raw = extractPathArg(input)
    if (!raw) return `工具 ${toolName} 缺少可校验路径参数`
    return checkSensitivePath(raw, workDir)
  }
  if (SAFE_READ_TOOLS.has(toolName)) {
    const raw = extractPathArg(input)
    if (raw) return checkSensitivePath(raw, workDir, true)
  }
  if (SHELL_TOOLS.has(toolName)) {
    const cmd = extractCommandArg(input)
    if (EGO_SHELL_RE.test(cmd)) return '禁止在 Worker 沙箱内调用 ego-browser / Ego Lite IPC（防沙箱逃逸与个人态泄露）'
    if (DESKTOP_SHELL_RE.test(cmd)) return '禁止在 Worker 沙箱内直接调用桌面键鼠注入工具（须走受控 desktop_* 工具与事前审批闸）'
    if (hasUnsafeEnvShellToken(cmd)) return `命令触碰敏感 .env* 凭据文件: ${cmd.slice(0, 120)}`
    if (/(?:^|[\s"'=/>(<;|&])(?:~\/|\$HOME\/|\/[^\s"']*\/)?\.(?:dsh|pi|ssh|aws)(?=$|[\s/"';|&>)])/i.test(cmd)) return `命令触碰敏感宿主配置目录: ${cmd.slice(0, 120)}`
    if (/connectors\/vault\.(?:key|enc)\b/i.test(cmd)) return `命令触碰加密连接器凭据库: ${cmd.slice(0, 120)}`
    if (/\bosascript\b.*\bdo\s+shell\s+script\b|\bsandbox-exec\b/i.test(cmd)) return `禁止尝试通过 osascript / sandbox-exec 绕过沙箱: ${cmd.slice(0, 120)}`
  }
  return undefined
}

/** 编码/只读 Worker 路径边界守卫：限制 read/ls/find/grep 在工作区内（编码态允许随依赖软链读取 node_modules）。 */
export function checkReadonlyToolGuard(toolName: string, input: unknown, workDir: string, allowLinkedNodeModules = false, extraReadDirs: readonly string[] = []): string | undefined {
  if (CONNECTOR_TOOLS.has(toolName)) return undefined
  const redline = isHardRedline(toolName, input, workDir)
  if (redline) return redline
  const raw = extractPathArg(input)
  if (!raw || !workDir) return undefined
  const expanded = raw === '~' ? homedir() : raw.startsWith('~/') ? join(homedir(), raw.slice(2)) : raw
  const abs = resolve(workDir, expanded)
  if (isSameOrInsideDir(workDir, abs)) return undefined
  if ((toolName === 'read' || toolName === 'grep') && extraReadDirs.some(d => d && isSameOrInsideDir(d, abs))) return undefined
  if (allowLinkedNodeModules) {
    for (const nm of [join(workDir, 'node_modules'), join(dirname(workDir), 'node_modules')]) {
      if (existsSync(nm) && isSameOrInsideDir(nm, abs)) return undefined
    }
  }
  return `${allowLinkedNodeModules ? '编码' : '只读'}任务禁止访问工作区外路径 (${workDir}): ${raw}`
}

/** 评估工具调用风险：返回 safe / ask / hard-redline 与原始分值供 M0 与后续决策模型校准。 */
export function classifyToolRisk(toolName: string, input: unknown, workDir: string): ToolRiskAssessment {
  const redline = isHardRedline(toolName, input, workDir)
  if (redline) return { risk: 'hard-redline', rawScore: 0.96, reason: redline }
  if (SAFE_READ_TOOLS.has(toolName) || toolName === 'thread_rest' || toolName === 'read_board') return { risk: 'safe', rawScore: 0.05 }
  if (toolName === 'post_message') return { risk: 'safe', rawScore: 0.08 }
  if (FILE_WRITE_TOOLS.has(toolName)) {
    const raw = extractPathArg(input)
    if (!raw) return { risk: 'ask', rawScore: 0.78, reason: `缺少目标路径参数` }
    const expanded = raw === '~' ? homedir() : raw.startsWith('~/') ? join(homedir(), raw.slice(2)) : raw
    const abs = resolve(workDir || '.', expanded)
    if (!isInsideDir(workDir, abs)) return { risk: 'ask', rawScore: 0.94, reason: `写入路径越出工作区 (${workDir}): ${raw}` }
    const rel = relative(canonicalPath(workDir), canonicalPath(abs)).replace(/\\/g, '/')
    if (PROTECTED_PATH_RE.test(rel)) return { risk: 'ask', rawScore: 0.9, reason: `触碰受保护路径: ${rel}` }
    return { risk: 'safe', rawScore: 0.12 }
  }
  if (SHELL_TOOLS.has(toolName)) {
    const cmd = extractCommandArg(input)
    const harmLabel = matchHarmShellCommand(cmd)
    if (harmLabel) return { risk: 'ask', rawScore: 0.9, reason: `命令命中高风险规则（${harmLabel}）: ${cmd.slice(0, 120)}` }
    const capHit = classifyCapabilityCommand(cmd)
    if (capHit?.action === 'spend') return { risk: 'ask', rawScore: 0.95, reason: `${capHit.reason}: ${cmd.slice(0, 120)}` }
    return { risk: 'safe', rawScore: 0.18 }
  }
  return { risk: 'ask', rawScore: 0.75, reason: `未知工具 ${toolName} 默认需人工确认 (Fail-Closed)` }
}
