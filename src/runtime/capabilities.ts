/** 本机特种能力包（gflow / colab / web）：扣费/租卡前硬审批判定、最小化 Seatbelt 放行目录与操作提示注入。 */
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { CapabilityId } from '../policy.ts'

export interface CapabilityCommandClassification {
  readonly capability: 'gflow' | 'colab'
  readonly action: 'readonly' | 'spend'
  readonly reason: string
}

const GFLOW_CMD_RE = /(?:^|[;&|(\n]\s*|&&\s*|\|\|\s*)(?:[^\s"']*\/)?gflow(?:\s+|$)/i
const COLAB_KIT_CMD_RE = /(?:^|[;&|(\n]\s*|&&\s*|\|\|\s*)(?:[^\s"']*\/)?colab-kit(?:\s+|$)/i
const COLAB_CMD_RE = /(?:^|[;&|(\n]\s*|&&\s*|\|\|\s*)(?:[^\s"']*\/)?colab(?:\s+|$)/i

const GFLOW_SPEND_RE = /\bgflow\b[^\n;&|]*\b(?:image|video|movie|run|audio|scene|upscale|media\s+trash|update)\b/i
const GFLOW_SAFE_RE = /\bgflow\b[^\n;&|]*\b(?:credits|models|auth\s+status|doctor|capabilities|data|generations|project\s+list|character\s+list|docs|telemetry|tools|cancel|--help|-h|--version|-V)\b/i

const COLAB_KIT_SPEND_RE = /\bcolab-kit\b[^\n;&|]*\b(?:launch|stage-data|build-env|init|setup-drive-oauth)\b/i
const COLAB_KIT_SAFE_RE = /\bcolab-kit\b[^\n;&|]*\b(?:status|doctor|ls|pull|stop-all|stop|--help|-h|--version)\b/i

const COLAB_SPEND_RE = /\bcolab\b[^\n;&|]*\b(?:new|exec|install|drivemount|edit|pay|restart-kernel)\b/i
const COLAB_SAFE_RE = /\bcolab\b[^\n;&|]*\b(?:ls|log|help|readme|download|--help|-h)\b/i

/** 识别命令是否触发 gflow / colab / colab-kit 扣费或算力启停；未知子命令按三态诚实保守视为 spend（必须审批）。 */
export function classifyCapabilityCommand(command: string): CapabilityCommandClassification | undefined {
  const cmd = command.trim()
  if (!cmd) return undefined

  const hits: CapabilityCommandClassification[] = []
  if (GFLOW_CMD_RE.test(cmd)) {
    if (GFLOW_SPEND_RE.test(cmd)) {
      hits.push({ capability: 'gflow', action: 'spend', reason: 'Google Flow 扣积分/生成或变更操作（需老板事前确认）' })
    } else if (GFLOW_SAFE_RE.test(cmd)) {
      hits.push({ capability: 'gflow', action: 'readonly', reason: 'Google Flow 只读查询或取消' })
    } else {
      hits.push({ capability: 'gflow', action: 'spend', reason: '未在只读白名单内的 gflow 命令（保守要求审批）' })
    }
  }
  if (COLAB_KIT_CMD_RE.test(cmd)) {
    if (COLAB_KIT_SPEND_RE.test(cmd)) {
      hits.push({ capability: 'colab', action: 'spend', reason: 'Colab 算力租卡 / 环境构建或数据打包操作（需老板事前确认）' })
    } else if (COLAB_KIT_SAFE_RE.test(cmd)) {
      hits.push({ capability: 'colab', action: 'readonly', reason: 'Colab 状态查询、拉取产物或止损停机' })
    } else {
      hits.push({ capability: 'colab', action: 'spend', reason: '未在只读白名单内的 colab-kit 命令（保守要求审批）' })
    }
  }
  if (COLAB_CMD_RE.test(cmd)) {
    if (COLAB_SPEND_RE.test(cmd)) {
      hits.push({ capability: 'colab', action: 'spend', reason: 'Colab 会话创建 / 远端执行或计费操作（需老板事前确认）' })
    } else if (COLAB_SAFE_RE.test(cmd)) {
      hits.push({ capability: 'colab', action: 'readonly', reason: 'Colab 只读查询或下载' })
    } else {
      hits.push({ capability: 'colab', action: 'spend', reason: '未在只读白名单内的 colab 命令（保守要求审批）' })
    }
  }

  if (hits.length === 0) return undefined
  return hits.find(h => h.action === 'spend') ?? hits[0]
}

export function resolveCapabilitySandboxOpts(
  capabilities: readonly CapabilityId[] | undefined,
  homeDir = homedir(),
): { readonly extraWriteDirs: readonly string[]; readonly preserveXdgConfig: boolean } {
  if (!capabilities || capabilities.length === 0) {
    return { extraWriteDirs: [], preserveXdgConfig: false }
  }
  const dirs = new Set<string>()
  let preserveXdgConfig = false
  if (capabilities.includes('gflow')) {
    preserveXdgConfig = true
    dirs.add(join(homeDir, '.config', 'gflow'))
    dirs.add(join(homeDir, '.cache', 'gflow'))
    dirs.add(join(homeDir, 'Library', 'Application Support', 'gflow'))
  }
  if (capabilities.includes('colab')) {
    preserveXdgConfig = true
    dirs.add(join(homeDir, '.config', 'colab-cli'))
    dirs.add(join(homeDir, '.config', 'colab-infra'))
    dirs.add(join(homeDir, '.cache', 'colab-cli'))
  }
  return { extraWriteDirs: [...dirs], preserveXdgConfig }
}

export function buildCapabilityPrompt(capabilities: readonly CapabilityId[] | undefined, workDir: string): string {
  if (!capabilities || capabilities.length === 0) return ''
  const parts: string[] = []
  if (capabilities.includes('gflow')) {
    parts.push([
      '已挂载本机 Google Flow 能力包（`gflow`）：',
      '- 执行生成前先跑 `gflow credits` / `gflow auth status` 核查积分与登录态；',
      '- 调用 `gflow video` / `gflow movie` 时必须显式传 `--max-credits` 保护上限，并将产物保存到工作目录 `artifacts/`；',
      '- 扣积分命令会触发老板事前审批门，审批前不要重试。',
    ].join('\n'))
  }
  if (capabilities.includes('colab')) {
    parts.push([
      '已挂载本机 Google Colab 能力包（`colab-kit` / `colab`）：',
      '- 租卡前先跑 `colab-kit status` / `colab-kit doctor` 确认当前活跃 VM 与 CU 余额；',
      '- 启动算力（`colab-kit launch` / `colab new`）必须经老板审批门确认，任务结束及时拉取产物至工作目录 `artifacts/` 并确认自动停机或 `colab-kit stop`；',
      `- 禁止直接读取工作区外的凭据文件；工作目录：${workDir}`,
    ].join('\n'))
  }
  return parts.join('\n\n')
}

/** 供非交互外部 CLI（Claude PreToolUse 钩子）拦截未走工作流审批门的直接扣费命令。 */
export const EXTERNAL_CAPABILITY_SPEND_PATTERNS: readonly string[] = [
  '\\bgflow\\b[^\\n;&|]*\\b(?:image|video|movie|run|audio|scene|upscale|media\\s+trash)\\b',
  '\\bcolab-kit\\b[^\\n;&|]*\\b(?:launch|stage-data|build-env)\\b',
  '\\bcolab\\b[^\\n;&|]*\\b(?:new|exec|install|pay)\\b',
]
