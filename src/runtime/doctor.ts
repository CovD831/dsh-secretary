/** 三档（当前落地 static / connect 两档）只读零副作用 Doctor 自检契约，绝不自动改写配置或触发计费模型请求。 */
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { LoadedModuleInfo } from '../modules/types.ts'
import type { Settings } from '../policy.ts'
import { inspectMcpConfigForDoctor } from './mcp-registry.ts'
import { isOsSandboxAvailable } from './sandbox.ts'

export type DoctorTier = 'static' | 'connect'
export type DoctorStatus = 'ok' | 'warn' | 'fail'

export interface DoctorCheckItem {
  readonly id: string
  readonly tier: DoctorTier
  readonly status: DoctorStatus
  readonly detail: string
  readonly fixHint?: string
}

export interface DoctorReport {
  readonly ok: boolean
  readonly tier: DoctorTier
  readonly checkedAt: string
  readonly summary: { readonly ok: number; readonly warn: number; readonly fail: number }
  readonly checks: readonly DoctorCheckItem[]
}

export interface RunDoctorInput {
  readonly tier?: DoctorTier
  readonly stateDir: string
  readonly workspaces?: Settings['workspaces']
  readonly providerCount?: number
  readonly modules?: readonly Pick<LoadedModuleInfo, 'id' | 'builtin' | 'error'>[]
  readonly connectorsCount?: number
  readonly skillsCount?: number
  readonly daemonUrl?: string
  readonly fetchImpl?: typeof fetch
  readonly depositsDir?: string
  readonly now?: () => Date
}

function readDiskWorkspaces(stateDir: string): Settings['workspaces'] {
  const dbPath = join(stateDir, 'state.sqlite')
  if (!existsSync(dbPath)) return []
  let db: DatabaseSync | undefined
  try {
    db = new DatabaseSync(dbPath, { readOnly: true })
    const row = db.prepare('SELECT value FROM kv WHERE key = ?').get('v3-settings') as { value?: string } | undefined
    if (!row?.value) return []
    const parsed = JSON.parse(row.value) as Partial<Settings>
    return Array.isArray(parsed.workspaces) ? parsed.workspaces : []
  } catch {
    return []
  } finally {
    try { db?.close() } catch { /* ignore */ }
  }
}

function readDiskProviderCount(stateDir: string): number {
  const fp = join(stateDir, 'models', 'byok-providers.json')
  if (!existsSync(fp)) return 0
  try {
    const parsed = JSON.parse(readFileSync(fp, 'utf8'))
    return Array.isArray(parsed) ? parsed.length : 0
  } catch {
    return 0
  }
}

function countSkillDirs(root: string): number {
  if (!existsSync(root)) return 0
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter(d => (d.isDirectory() || d.isSymbolicLink()) && existsSync(join(root, d.name, 'SKILL.md')))
      .length
  } catch { return 0 }
}

function countStaticSkills(stateDir: string, workspaces: Settings['workspaces']): number {
  let n = countSkillDirs(join(stateDir, 'skills'))
  for (const w of workspaces) {
    n += countSkillDirs(join(w.repository, '.agents', 'skills'))
    n += countSkillDirs(join(w.repository, '.claude', 'skills'))
  }
  return n
}

function checkBuiltinDeposits(
  modules: RunDoctorInput['modules'],
  depositsDir: string | undefined,
): DoctorCheckItem {
  if (modules) {
    const builtins = modules.filter(m => m.builtin)
    const broken = builtins.filter(m => Boolean(m.error))
    if (broken.length > 0) {
      return { id: 'modules/builtins', tier: 'static', status: 'fail', detail: `${broken.length} 个内置模块加载异常: ${broken.map(b => b.id).join(', ')}`, fixHint: '检查对应 deposits/*/DEPOSIT.md 格式与前置字段' }
    }
    return { id: 'modules/builtins', tier: 'static', status: 'ok', detail: `已加载 ${builtins.length} 个内置沉淀模块（全部正常）` }
  }
  if (depositsDir && existsSync(depositsDir)) {
    const dirs = readdirSync(depositsDir, { withFileTypes: true }).filter(d => d.isDirectory() && existsSync(join(depositsDir, d.name, 'DEPOSIT.md')))
    return { id: 'modules/builtins', tier: 'static', status: 'ok', detail: `检测到 ${dirs.length} 个内置沉淀目录` }
  }
  return { id: 'modules/builtins', tier: 'static', status: 'warn', detail: '未定位到内置 deposits 目录', fixHint: '请在仓库根目录运行或指定模块目录' }
}

/** 执行纯只读、零副作用与零计费的 Doctor 诊断检查，供 CLI 与 GET /api/doctor 共用。 */
export async function runDoctorChecks(input: RunDoctorInput): Promise<DoctorReport> {
  const tier: DoctorTier = input.tier === 'connect' ? 'connect' : 'static'
  const checks: DoctorCheckItem[] = []

  checks.push(existsSync(input.stateDir)
    ? { id: 'env/state-dir', tier: 'static', status: 'ok', detail: `状态目录存在：${input.stateDir}` }
    : { id: 'env/state-dir', tier: 'static', status: 'warn', detail: `状态目录尚未初始化：${input.stateDir}`, fixHint: '首次启动 `secretary start` 后自动创建' })

  try {
    const ver = execFileSync('git', ['--version'], { encoding: 'utf8', timeout: 3000 }).trim()
    checks.push({ id: 'env/git', tier: 'static', status: 'ok', detail: ver || 'git 可用' })
  } catch (err) {
    checks.push({ id: 'env/git', tier: 'static', status: 'fail', detail: `git 不可用：${err instanceof Error ? err.message : String(err)}`, fixHint: '安装 Git 并确认处于 PATH 中' })
  }

  checks.push(isOsSandboxAvailable()
    ? { id: 'sandbox/seatbelt', tier: 'static', status: 'ok', detail: 'OS 沙箱隔离可用' }
    : { id: 'sandbox/seatbelt', tier: 'static', status: 'warn', detail: '当前平台未检测到 sandbox-exec OS 沙箱', fixHint: '建议在 macOS Seatbelt 或容器隔离环境中运行编码任务' })

  const providerCount = input.providerCount ?? readDiskProviderCount(input.stateDir)
  checks.push(providerCount > 0
    ? { id: 'providers/configured', tier: 'static', status: 'ok', detail: `已配置 ${providerCount} 个 BYOK 模型服务商` }
    : { id: 'providers/configured', tier: 'static', status: 'warn', detail: '尚未配置任何 BYOK 模型服务商', fixHint: '打开设置「模型与仓库」添加或同步 API Provider' })

  const workspaces = input.workspaces ?? readDiskWorkspaces(input.stateDir)
  const missingWs = workspaces.filter(w => !existsSync(w.repository)).map(w => w.id)
  if (workspaces.length === 0) {
    checks.push({ id: 'workspaces/repos', tier: 'static', status: 'warn', detail: '尚未配置工作区仓库（0 个）', fixHint: '可在设置页「模型与仓库」添加本地 Git 仓库' })
  } else if (missingWs.length > 0) {
    checks.push({ id: 'workspaces/repos', tier: 'static', status: 'fail', detail: `以下工作区目录不存在: ${missingWs.join(', ')}`, fixHint: '核对工作区 repository 本地绝对路径' })
  } else {
    checks.push({ id: 'workspaces/repos', tier: 'static', status: 'ok', detail: `已核对 ${workspaces.length} 个工作区仓库目录均存在` })
  }

  checks.push(checkBuiltinDeposits(input.modules, input.depositsDir))

  const skillsCount = input.skillsCount ?? countStaticSkills(input.stateDir, workspaces)
  checks.push({ id: 'skills/discovered', tier: 'static', status: 'ok', detail: `已发现 ${skillsCount} 个有效 Skill（按 工作区 > 托管 > 导入 分层加载）` })

  if (tier === 'connect') {
    const base = (input.daemonUrl ?? 'http://127.0.0.1:4330').replace(/\/+$/, '')
    const doFetch = input.fetchImpl ?? fetch
    try {
      const res = await doFetch(`${base}/api/health`, { signal: AbortSignal.timeout(3000) })
      checks.push(res.ok
        ? { id: 'daemon/health', tier: 'connect', status: 'ok', detail: `后台服务健康 (${base}, HTTP ${res.status})` }
        : { id: 'daemon/health', tier: 'connect', status: 'fail', detail: `后台服务返回异常状态 HTTP ${res.status}`, fixHint: '检查服务日志并尝试重启 `secretary start`' })
    } catch (err) {
      checks.push({ id: 'daemon/health', tier: 'connect', status: 'fail', detail: `后台服务不可达 (${base}): ${err instanceof Error ? err.message : String(err)}`, fixHint: '执行 `node lib/cli.js start` 拉起本地服务' })
    }

    const connCount = input.connectorsCount ?? 0
    checks.push({ id: 'connectors/configured', tier: 'connect', status: 'ok', detail: `已挂载 ${connCount} 个外部连接器配置（只读统计，未发起计费或写调用）` })

    const mcpStat = inspectMcpConfigForDoctor(input.stateDir)
    checks.push(mcpStat.errors.length > 0
      ? { id: 'mcp/configured', tier: 'connect', status: 'fail', detail: `MCP 配置解析失败: ${mcpStat.errors[0]}`, fixHint: '检查 stateDir/mcp.json 格式' }
      : { id: 'mcp/configured', tier: 'connect', status: 'ok', detail: `已配置 ${mcpStat.enabled} 个启用 / ${mcpStat.disabled} 个停用 MCP 服务（只读统计，未启动子进程）` })
  }

  const summary = {
    ok: checks.filter(c => c.status === 'ok').length,
    warn: checks.filter(c => c.status === 'warn').length,
    fail: checks.filter(c => c.status === 'fail').length,
  }
  return { ok: summary.fail === 0, tier, checkedAt: (input.now ?? (() => new Date()))().toISOString(), summary, checks }
}
