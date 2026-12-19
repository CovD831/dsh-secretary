/** 只读 Worker 专用零 Shell Git 只读查询工具（白名单子命令 + 严格参数/凭据校验 + 脱敏限长）。 */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import { redactValue } from '../spine/redact.ts'

const execFileAsync = promisify(execFile)
const MAX_OUT_CHARS = 16_000
const GIT_EXEC_OPTS = { timeout: 10_000, maxBuffer: 2 * 1024 * 1024, encoding: 'utf8' as const }

const DANGEROUS_GIT_FLAG_RE = /^(?:-c|--config(?:-env)?|--exec(?:-path)?|--upload-pack|--receive-pack|--ext-diff|--textconv|-o|--output|--git-dir|--work-tree)(?:=|$)/i
const SHORT_DANGEROUS_FLAG_RE = /^-[co](?:$|[^-])/i
const BRANCH_READONLY_FLAG_RE = /^(?:--list|-l|--show-current|-a|--all|-r|--remotes|-v|-vv|--(?:contains|no-contains|merged|no-merged)(?:=[^\s]+)?|--sort=[^\s]+)$/
const SAFE_ENV_TEMPLATE_RE = /(?:^|\/)\.env(?:\.[A-Za-z0-9_-]+)*\.(?:example|sample|template)$/i
const ENV_TARGET_RE = /(?:^|\/)\.env(?:\*|\.[A-Za-z0-9_*-]+|rc)?(?=$|\/)/i
const PRIVATE_KEY_RE = /(?:^|\/)(?:\.ssh|\.aws|\.dsh|\.pi|connectors\/vault\.(?:key|enc)|id_(?:rsa|ed25519|ecdsa|dsa)|[^/]+_ed25519|.*private[_-]?key(?:\.[^/.]+)?|.*\.(?:pem|key|p12|pfx))(?=$|\/)/i

type GitReadonlySubcommand = 'status' | 'log' | 'diff' | 'show' | 'branch' | 'rev-parse'
type GitReadonlyDetails = { readonly ok: boolean; readonly subcommand?: GitReadonlySubcommand; readonly truncated?: boolean; readonly error?: string }

function extractArgCandidates(raw: string): string[] {
  const norm = raw.replace(/\\/g, '/'), stripped = norm.replace(/^:\([^)]*\)/, ''), out = [norm, stripped]
  const colonIdx = stripped.lastIndexOf(':')
  if (colonIdx >= 0) out.push(stripped.slice(colonIdx + 1))
  const eqIdx = stripped.indexOf('=')
  if (stripped.startsWith('--') && eqIdx > 0) out.push(stripped.slice(eqIdx + 1))
  return out
}

function validateGitArg(subcommand: GitReadonlySubcommand, arg: string): string | undefined {
  if (/[\0\r\n]/.test(arg)) return 'Git 参数包含非法控制字符'
  if (DANGEROUS_GIT_FLAG_RE.test(arg) || SHORT_DANGEROUS_FLAG_RE.test(arg)) return `禁止使用高风险 Git 参数: ${arg}`
  if ((arg === '-p' || arg === '--patch') && subcommand !== 'log' && subcommand !== 'show') return `参数 ${arg} 仅允许用于 log / show`
  if (subcommand === 'branch' && !BRANCH_READONLY_FLAG_RE.test(arg)) return `branch 仅允许只读查询参数，拒绝参数或位置分支名: ${arg}`
  for (const cand of extractArgCandidates(arg)) {
    if (PRIVATE_KEY_RE.test(cand)) return `禁止通过 git_readonly 读取私钥或敏感目录: ${arg}`
    if (ENV_TARGET_RE.test(cand) && !SAFE_ENV_TEMPLATE_RE.test(cand)) return `禁止通过 git_readonly 读取敏感 .env 文件: ${arg}`
  }
  return undefined
}

function clipOutput(text: string): { readonly text: string; readonly truncated: boolean } {
  if (text.length <= MAX_OUT_CHARS) return { text, truncated: false }
  const suffix = '\n…[truncated]'
  return { text: `${text.slice(0, MAX_OUT_CHARS - suffix.length)}${suffix}`, truncated: true }
}

function failResult(error: string): { content: { type: 'text'; text: string }[]; details: GitReadonlyDetails } {
  const clean = String(redactValue(error).value).slice(0, 1200)
  return { content: [{ type: 'text', text: JSON.stringify({ ok: false, error: clean }) }], details: { ok: false, error: clean } }
}

export function createGitReadonlyToolDefinition(workDir: string): ToolDefinition {
  return defineTool({
    name: 'git_readonly',
    label: 'Git Read-Only',
    description: '只读 Git 仓库查询工具（仅支持 status / log / diff / show / branch / rev-parse；严禁写参数与敏感凭据读取）。',
    annotations: { readOnlyHint: true },
    parameters: Type.Object({
      subcommand: Type.Union([Type.Literal('status'), Type.Literal('log'), Type.Literal('diff'), Type.Literal('show'), Type.Literal('branch'), Type.Literal('rev-parse')]),
      args: Type.Optional(Type.Array(Type.String())),
    }),
    execute: async (_id, params, signal) => {
      const safeArgs = Array.isArray(params.args) ? params.args : []
      for (const arg of safeArgs) {
        const err = validateGitArg(params.subcommand, arg)
        if (err) return failResult(err)
      }
      try {
        const { stdout } = await execFileAsync('git', ['--no-pager', params.subcommand, ...safeArgs], {
          ...GIT_EXEC_OPTS,
          cwd: workDir,
          ...(signal ? { signal } : {}),
          env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
        })
        const clean = String(redactValue(stdout).value)
        const clipped = clipOutput(clean)
        return {
          content: [{ type: 'text', text: clipped.text || '(no output)' }],
          details: { ok: true, subcommand: params.subcommand, truncated: clipped.truncated },
        }
      } catch (err) {
        const rawErr = (err as { stderr?: string })?.stderr?.trim() || (err instanceof Error ? err.message : String(err))
        return failResult(rawErr || 'git_readonly 执行失败')
      }
    },
  }) as unknown as ToolDefinition
}
