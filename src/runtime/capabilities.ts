/** 本机特种能力包（gflow / colab / web / github / cloudflare）：变更与扣费前硬审批、最小化 Seatbelt 放行与提示注入。 */
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { CapabilityId } from '../policy.ts'

export interface CapabilityCommandClassification {
  readonly capability: 'gflow' | 'colab' | 'github' | 'cloudflare'
  readonly action: 'readonly' | 'spend'
  readonly reason: string
}

const GFLOW_CMD_RE = /(?:^|[;&|(\n]\s*|&&\s*|\|\|\s*)(?:[^\s"']*\/)?gflow(?:\s+|$)/i
const COLAB_KIT_CMD_RE = /(?:^|[;&|(\n]\s*|&&\s*|\|\|\s*)(?:[^\s"']*\/)?colab-kit(?:\s+|$)/i
const COLAB_CMD_RE = /(?:^|[;&|(\n]\s*|&&\s*|\|\|\s*)(?:[^\s"']*\/)?colab(?:\s+|$)/i
const GH_CMD_RE = /(?:^|[;&|(\n]\s*|&&\s*|\|\|\s*)(?:[^\s"']*\/)?gh(?:\s+|$)/i
const WRANGLER_CMD_RE = /(?:^|[;&|(\n]\s*|&&\s*|\|\|\s*)(?:(?:npx|pnpm\s+exec|pnpm\s+dlx)\s+)?(?:[^\s"']*\/)?wrangler(?:\s+|$)/i

const GFLOW_SPEND_RE = /\bgflow\b[^\n;&|]*\b(?:image|video|movie|run|audio|scene|upscale|media\s+trash|update)\b/i
const GFLOW_SAFE_RE = /\bgflow\b[^\n;&|]*\b(?:credits|models|auth\s+status|doctor|capabilities|data|generations|project\s+list|character\s+list|docs|telemetry|tools|cancel|--help|-h|--version|-V)\b/i

const COLAB_KIT_SPEND_RE = /\bcolab-kit\b[^\n;&|]*\b(?:launch|stage-data|build-env|init|setup-drive-oauth)\b/i
const COLAB_KIT_SAFE_RE = /\bcolab-kit\b[^\n;&|]*\b(?:status|doctor|ls|pull|stop-all|stop|--help|-h|--version)\b/i

const COLAB_SPEND_RE = /\bcolab\b[^\n;&|]*\b(?:new|exec|install|drivemount|edit|pay|restart-kernel)\b/i
const COLAB_SAFE_RE = /\bcolab\b[^\n;&|]*\b(?:ls|log|help|readme|download|--help|-h)\b/i

const GH_MUTATE_RE = /\bgh\b[^\n;&|]*(?:\b(?:pr|issue)\s+(?:create|merge|close|reopen|edit|comment|review|ready|checkout|delete|transfer|pin|unpin|lock|unlock)|(?:\brepo|\brelease|\bgist|\bsecret|\bvariable|\bssh-key|\bgpg-key)\s+(?:create|delete|edit|set|remove|rename|archive|fork|upload)|(?:\bworkflow\s+(?:run|enable|disable))|(?:\brun\s+(?:rerun|cancel|delete))|(?:\bauth\s+(?:login|logout|token|refresh))|\bapi\b[^\n;&|]*(?:-X\s*(?:POST|PUT|PATCH|DELETE)|--method(?:=|\s+)(?:POST|PUT|PATCH|DELETE)|(?:^|\s)(?:-f|-F|--field|--raw-field|--input)\b))/i
const GH_SAFE_RE = /\bgh\b[^\n;&|]*(?:\b(?:pr|issue)\s+(?:list|view|status|checks|diff)|\brepo\s+(?:view|list)|\brun\s+(?:list|view)|\brelease\s+(?:list|view)|\bworkflow\s+(?:list|view)|\bauth\s+status|\bstatus\b|\bsearch\s+(?:repos|issues|prs|code|commits)|\bapi\b|--help|-h|--version)/i

const WRANGLER_MUTATE_RE = /\bwrangler\b[^\n;&|]*\b(?:deploy|publish|delete|destroy|rollback|secret\s+(?:put|delete|bulk)|pages\s+(?:deploy|project\s+create|project\s+delete)|d1\s+(?:execute|create|delete|migrations\s+apply)|kv(?::|\s+)(?:key\s+(?:put|delete)|namespace\s+(?:create|delete)|bulk\s+(?:put|delete))|r2\s+(?:bucket\s+(?:create|delete)|object\s+(?:put|delete))|queues\s+(?:create|delete)|login|logout)\b/i
const WRANGLER_SAFE_RE = /\bwrangler\b[^\n;&|]*(?:\bwhoami\b|\bdeployments\s+list\b|\bversions\s+list\b|\bpages\s+(?:project\s+list|deployment\s+list)\b|\bd1\s+(?:list|info)\b|\bkv(?::|\s+)(?:namespace\s+list|key\s+(?:list|get))\b|\br2\s+bucket\s+list\b|\bsecret\s+list\b|--help|-h|--version|-v)/i

function classifyCommandSegment(cmd: string, hits: CapabilityCommandClassification[]): void {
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
  if (GH_CMD_RE.test(cmd)) {
    if (GH_MUTATE_RE.test(cmd)) {
      hits.push({ capability: 'github', action: 'spend', reason: 'GitHub CLI 外部写/发布/变更操作（需老板事前确认）' })
    } else if (GH_SAFE_RE.test(cmd)) {
      hits.push({ capability: 'github', action: 'readonly', reason: 'GitHub CLI 只读查询' })
    } else {
      hits.push({ capability: 'github', action: 'spend', reason: '未在只读白名单内的 gh 命令（保守要求审批）' })
    }
  }
  if (WRANGLER_CMD_RE.test(cmd)) {
    if (WRANGLER_MUTATE_RE.test(cmd)) {
      hits.push({ capability: 'cloudflare', action: 'spend', reason: 'Cloudflare Wrangler 部署/写入或变更操作（需老板事前确认）' })
    } else if (WRANGLER_SAFE_RE.test(cmd)) {
      hits.push({ capability: 'cloudflare', action: 'readonly', reason: 'Cloudflare Wrangler 只读查询' })
    } else {
      hits.push({ capability: 'cloudflare', action: 'spend', reason: '未在只读白名单内的 wrangler 命令（保守要求审批）' })
    }
  }
}

/** 识别命令是否触发 gflow / colab / colab-kit / gh / wrangler 扣费或外发变更；按命令分段聚合，任一段命中 spend 即升级。 */
export function classifyCapabilityCommand(command: string): CapabilityCommandClassification | undefined {
  const trimmed = command.trim()
  if (!trimmed) return undefined
  const hits: CapabilityCommandClassification[] = []
  for (const seg of trimmed.split(/(?:&&|\|\||[;&|\n])+/)) {
    const clean = seg.trim()
    if (clean) classifyCommandSegment(clean, hits)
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
  if (capabilities.includes('github')) {
    preserveXdgConfig = true
    dirs.add(join(homeDir, '.config', 'gh'))
  }
  if (capabilities.includes('cloudflare')) {
    preserveXdgConfig = true
    dirs.add(join(homeDir, '.wrangler'))
    dirs.add(join(homeDir, '.config', '.wrangler'))
    dirs.add(join(homeDir, 'Library', 'Preferences', '.wrangler'))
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
  if (capabilities.includes('github')) {
    parts.push([
      '已挂载本机 GitHub CLI 能力包（`gh`）：',
      '- 只读查询（`gh pr list/view`、`gh issue list/view`、`gh run list`、`gh auth status`）可直接执行；',
      '- 任何对外写入/合入/发布操作（`gh pr create/merge`、`gh issue create`、`gh release create` 等）会触发事前审批门，严禁尝试读取 `gh auth token` 或本机凭据文件。',
    ].join('\n'))
  }
  if (capabilities.includes('cloudflare')) {
    parts.push([
      '已挂载本机 Cloudflare CLI 能力包（`wrangler`）：',
      '- 只读查询（`wrangler whoami`、`wrangler deployments list`、`wrangler d1 list`、`wrangler kv namespace list`）可直接执行；',
      '- 部署、改写 KV/D1/R2 或修改 Secret（`wrangler deploy` / `wrangler secret put` / `wrangler pages deploy`）必须经老板审批门确认。',
    ].join('\n'))
  }
  if (capabilities.includes('ego')) {
    parts.push([
      '已挂载宿主受控浏览器桥接能力（`ego`）：',
      '- 只能调用结构化 `ego_*` 工具（`ego_open` / `ego_snapshot` / `ego_screenshot` / `ego_finish`，以及非只读模式下的 `ego_act` / `ego_upload` / `ego_handoff`）；',
      '- 严禁在 `bash` / Shell 中直接调用 `ego-browser` 或访问 `~/.local/share/ego`、`com.citrolabs.ego.*`（沙箱硬拦截）；',
      '- 若使用已登记持久账号工位（如 `xhs-main`），在 `ego_*` 参数传 `account` 复用登录态并在末尾调 `ego_finish({ account })` 仅释放互斥锁；点击最终发布前务必先调 `ego_stage_publish` 截屏提交老板预览拍板；',
      '- 仅操作 Agent 自创的 `dsh:<taskId>:<slug>` 或已登记账号空间，严禁读取、操作或关闭 `(user)` 用户标签页；高危点击、上传与人工接力须等待老板单次审批。',
    ].join('\n'))
  }
  if (capabilities.includes('desktop')) {
    parts.push([
      '已挂载宿主受控桌面手眼能力（`desktop`）：',
      '- 网页任务仍优先走 `ego_*` 隔离标签页，仅非网页原生桌面软件使用 `desktop_observe` / `desktop_act`；',
      '- 先调 `desktop_observe` 读取前台窗口与无障碍控件坐标（AX 树优先），仅自绘画面再附带截图；',
      '- 禁止在 `bash` 中直接调用 `osascript` / `cliclick` / `deskdive`；人手移动物理鼠标即刻熔断，敏感窗口（钥匙串/密码库/支付）硬拒绝。',
    ].join('\n'))
  }
  return parts.join('\n\n')
}

export function assertEgoCapabilitySupportedOnHarness(
  harness: string,
  capabilities: readonly CapabilityId[] | undefined,
): { readonly ok: true } | { readonly ok: false; readonly status: 'unmeasured'; readonly reason: string } {
  const needPi = (['ego', 'desktop'] as const).filter(c => capabilities?.includes(c))
  if (needPi.length === 0 || harness === 'pi') return { ok: true }
  const label = needPi.map(c => `${c}_*`).join(' / ')
  return {
    ok: false,
    status: 'unmeasured',
    reason: `外部 CLI harness (${harness}) 不支持注入受控 ${label} 自定义工具；已拒绝静默放行，请改用 pi harness 或移除 ${needPi.join('/')} 能力（严禁在 bash 中绕过调用）。`,
  }
}

/** 供非交互外部 CLI（Claude PreToolUse 钩子）拦截未走工作流审批门的直接扣费/外发变更命令。 */
export const EXTERNAL_CAPABILITY_SPEND_PATTERNS: readonly string[] = [
  '\\bgflow\\b[^\\n;&|]*\\b(?:image|video|movie|run|audio|scene|upscale|media\\s+trash)\\b',
  '\\bcolab-kit\\b[^\\n;&|]*\\b(?:launch|stage-data|build-env)\\b',
  '\\bcolab\\b[^\\n;&|]*\\b(?:new|exec|install|pay)\\b',
  '\\bgh\\b[^\\n;&|]*(?:\\b(?:pr|issue)\\s+(?:create|merge|close|reopen|edit|comment|review|delete|transfer|pin|unpin|lock|unlock)|\\brelease\\s+(?:create|delete|upload)|\\bauth\\s+token\\b|\\bapi\\b[^\\n;&|]*(?:-X\\s*(?:POST|PUT|PATCH|DELETE)|--method(?:=|\\s+)(?:POST|PUT|PATCH|DELETE)|(?:^|\\s)(?:-f|-F|--field|--raw-field|--input)\\b))',
  '\\bwrangler\\b[^\\n;&|]*\\b(?:deploy|publish|delete|destroy|secret\\s+(?:put|delete)|pages\\s+deploy|d1\\s+execute)\\b',
]
