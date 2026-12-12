/** 三档零阻力模块热加载器：扫描 .md/SKILL.md、单文件 .ts、Sidecar 与严格 Deposit，带渐进式准入与 M0 遥测。 */
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { compileDeclarativeEntry } from '../judgement/declarative.ts'
import { loadDepositPackage, runDepositCases } from '../judgement/deposit.ts'
import { parseFrontmatterData } from '../judgement/yaml.ts'
import type { SpineAppender } from '../spine/types.ts'
import type { StateStore } from '../storage/state-store.ts'
import { buildModuleBindings, type BindableModule, type BuildBindingsInput } from './bindings.ts'
import { classifyDepositCapability, type LoadedDepositPackage } from './deposit-runtime.ts'
import type {
  LoadedModuleInfo, ModuleInvocationMetric, ModuleRuntimeBindings, ModuleStage, SidecarManifest,
} from './types.ts'

interface InternalModule extends BindableModule {
  info: LoadedModuleInfo
  depositDir?: string
  depositPkg?: LoadedDepositPackage
}

export interface ModuleManagerOptions {
  readonly moduleDirs: readonly string[]
  readonly builtinModuleDirs?: readonly string[]
  readonly store: StateStore
  readonly appender: SpineAppender
  readonly now?: () => Date
}

const KV_MODULE_STAGES = 'v3-module-stages'

function hasNonEmptyCaseDir(dirPath: string): boolean {
  if (!existsSync(dirPath)) return false
  try {
    return readdirSync(dirPath).some(f => f.endsWith('.json'))
  } catch {
    return false
  }
}

function parseMarkdownModule(filePath: string, defaultId: string): { id: string; name: string; description?: string; body: string; defaultStage: ModuleStage } {
  const raw = readFileSync(filePath, 'utf8')
  const fm = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n([\s\S]*))?$/.exec(raw.trimStart())
  if (!fm) return { id: defaultId, name: defaultId, body: raw.trim(), defaultStage: 'active' }
  try {
    const meta = parseFrontmatterData(fm[1]!)
    const id = typeof meta['id'] === 'string' && meta['id'].trim() ? meta['id'].trim()
      : typeof meta['name'] === 'string' && meta['name'].trim() ? meta['name'].trim() : defaultId
    const name = typeof meta['name'] === 'string' && meta['name'].trim() ? meta['name'].trim() : id
    const description = typeof meta['description'] === 'string' ? meta['description'].trim() : undefined
    const rawStage = typeof meta['stage'] === 'string' ? meta['stage'] : undefined
    const defaultStage: ModuleStage = (rawStage === 'shadow' || rawStage === 'observe' || rawStage === 'active' || rawStage === 'disabled') ? rawStage : 'active'
    return { id, name, ...(description ? { description } : {}), body: (fm[2] ?? '').trim(), defaultStage }
  } catch {
    return { id: defaultId, name: defaultId, body: raw.trim(), defaultStage: 'active' }
  }
}

export class ModuleManager {
  private modules = new Map<string, InternalModule>()
  private opChain: Promise<unknown> = Promise.resolve()
  private readonly now: () => Date
  private invokeSeq = 0

  constructor(private readonly opts: ModuleManagerOptions) {
    this.now = opts.now ?? (() => new Date())
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.opChain.then(fn, fn)
    this.opChain = run.then(() => undefined, () => undefined)
    return run
  }

  private stageOverrides(): Record<string, ModuleStage> {
    return this.opts.store.getRaw<Record<string, ModuleStage>>(KV_MODULE_STAGES) ?? {}
  }

  private saveStageOverride(id: string, stage: ModuleStage): void {
    const cur = this.stageOverrides()
    cur[id] = stage
    this.opts.store.setRaw(KV_MODULE_STAGES, cur)
  }

  private recordMetric(m: ModuleInvocationMetric): void {
    this.opts.appender.append({
      id: `mod:inv:${m.moduleId}:${++this.invokeSeq}`,
      at: this.now().toISOString(),
      stream: m.taskId ? `ticket:${m.taskId}` : `module:${m.moduleId}`,
      type: 'module.invoked',
      source: { kind: 'system', ref: `module:${m.moduleId}` },
      evidence: [],
      taint: 'trusted',
      payload: { ...m },
    })
  }

  /** 热扫描所有配置目录（先内置只读沉淀目录默认 observe，再用户目录覆盖），容忍损坏模块并在状态中诚实报告 error。 */
  reload(): Promise<LoadedModuleInfo[]> {
    return this.enqueue(() => this.reloadUnlocked())
  }

  private async reloadUnlocked(): Promise<LoadedModuleInfo[]> {
    const next = new Map<string, InternalModule>()
    const overrides = this.stageOverrides()
    const scanDirs: Array<{ dir: string; builtin: boolean }> = [
      ...(this.opts.builtinModuleDirs ?? []).map(dir => ({ dir, builtin: true })),
      ...this.opts.moduleDirs.map(dir => ({ dir, builtin: false })),
    ]

    for (const { dir: rootRaw, builtin } of scanDirs) {
      const root = resolve(rootRaw)
      if (!existsSync(root)) continue
      for (const ent of readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (ent.name.startsWith('.')) continue
        const full = join(root, ent.name)
        if (ent.isFile() && ent.name.endsWith('.md')) {
          const id = basename(ent.name, '.md')
          const parsed = parseMarkdownModule(full, id)
          const stage = overrides[parsed.id] ?? (builtin ? 'observe' : parsed.defaultStage)
          next.set(parsed.id, {
            info: {
              id: parsed.id, name: parsed.name, kind: 'markdown', stage, path: full, hooks: ['before_agent_start'],
              ...(parsed.description ? { description: parsed.description } : {}), hasCases: false,
              ...(builtin ? { builtin: true } : {}), runtimeCapability: 'playbook',
            },
            markdownBody: parsed.body,
          })
          continue
        }
        if (ent.isFile() && ent.name.endsWith('.ts') && !ent.name.endsWith('.d.ts')) {
          const id = basename(ent.name, '.ts')
          const stage = overrides[id] ?? (builtin ? 'observe' : 'active')
          const casesDir = join(root, `${id}.cases`)
          next.set(id, {
            info: {
              id, name: id, kind: 'ts', stage, path: full, hooks: ['pi.extension'], hasCases: hasNonEmptyCaseDir(casesDir),
              ...(builtin ? { builtin: true } : {}), runtimeCapability: 'executable',
            },
          })
          continue
        }
        if (!ent.isDirectory()) continue

        const sidecarJson = join(full, 'module.json')
        if (existsSync(sidecarJson)) {
          try {
            const manifest = JSON.parse(readFileSync(sidecarJson, 'utf8')) as SidecarManifest
            if (!manifest.id || !Array.isArray(manifest.hooks) || (!manifest.command?.length && !manifest.url)) {
              throw new Error('module.json 必须包含 id、hooks 以及 command 或 url')
            }
            const hasCases = hasNonEmptyCaseDir(join(full, manifest.casesPath ?? 'cases'))
            const stage = overrides[manifest.id] ?? (builtin ? 'observe' : (manifest.stage ?? 'observe'))
            next.set(manifest.id, {
              info: {
                id: manifest.id, name: manifest.name ?? manifest.id, kind: 'sidecar', stage, path: sidecarJson,
                hooks: manifest.hooks, ...(manifest.description ? { description: manifest.description } : {}), hasCases,
                ...(builtin ? { builtin: true } : {}), runtimeCapability: 'executable',
              },
              sidecar: { manifest, dir: full },
            })
          } catch (err) {
            next.set(ent.name, {
              info: {
                id: ent.name, name: ent.name, kind: 'sidecar', stage: 'disabled', path: sidecarJson,
                hooks: [], hasCases: false, error: err instanceof Error ? err.message : String(err),
              },
            })
          }
          continue
        }

        const skillMd = join(full, 'SKILL.md')
        if (existsSync(skillMd)) {
          const parsed = parseMarkdownModule(skillMd, ent.name)
          const stage = overrides[parsed.id] ?? (builtin ? 'observe' : parsed.defaultStage)
          next.set(parsed.id, {
            info: {
              id: parsed.id, name: parsed.name, kind: 'markdown', stage, path: skillMd, hooks: ['before_agent_start'],
              ...(parsed.description ? { description: parsed.description } : {}), hasCases: false,
              ...(builtin ? { builtin: true } : {}), runtimeCapability: 'playbook',
            },
            markdownBody: parsed.body,
          })
          continue
        }

        const depositMd = join(full, 'DEPOSIT.md')
        if (existsSync(depositMd)) {
          try {
            const loaded = await loadDepositPackage(full)
            const id = loaded.admission.admitted ? loaded.admission.manifest.id : ent.name
            const rawDepStage = loaded.admission.admitted ? loaded.admission.manifest.stage : undefined
            const mappedDepStage: ModuleStage = rawDepStage === 'retired' || !loaded.admission.admitted
              ? 'disabled'
              : (builtin ? 'observe' : (rawDepStage ?? 'shadow'))
            const stage: ModuleStage = overrides[id] ?? mappedDepStage
            const cap = loaded.admission.admitted
              ? classifyDepositCapability(loaded.admission.manifest, Boolean(loaded.admission.manifest.playbook?.steps?.length))
              : undefined
            const desc = loaded.admission.admitted
              ? (loaded.admission.manifest.playbook?.summary || loaded.admission.sections?.intent?.split('\n')[0]?.slice(0, 120))
              : undefined
            const rawDeposit = readFileSync(depositMd, 'utf8').replace(/^---\r?\n[\s\S]*?\r?\n---/, '')
            const headingName = /^#\s+(.+)$/m.exec(rawDeposit)?.[1]?.trim()
            const displayName = headingName || (loaded.admission.admitted ? loaded.admission.manifest.playbook?.summary?.trim() : undefined) || id
            next.set(id, {
              info: {
                id, name: displayName, kind: 'deposit', stage, path: depositMd,
                hooks: cap ? cap.hooks : [],
                ...(desc ? { description: desc } : {}),
                hasCases: loaded.cases.length > 0,
                ...(builtin ? { builtin: true } : {}),
                ...(cap ? { runtimeCapability: cap.capability, runtimeNote: cap.note } : {}),
                ...(!loaded.admission.admitted ? { error: loaded.admission.violations.map(v => v.reason).join('; ') } : {}),
              },
              depositDir: full,
              depositPkg: loaded,
            })
          } catch (err) {
            next.set(ent.name, {
              info: { id: ent.name, name: ent.name, kind: 'deposit', stage: 'disabled', path: depositMd, hooks: [], hasCases: false, error: err instanceof Error ? err.message : String(err) },
            })
          }
        }
      }
    }

    this.modules = next
    return this.list()
  }

  list(): LoadedModuleInfo[] { return [...this.modules.values()].map(m => m.info) }
  get(id: string): LoadedModuleInfo | undefined { return this.modules.get(id)?.info }
  getModuleDirs(): string[] { return this.opts.moduleDirs.map(d => resolve(d)) }

  /** 只读检查单个模块的完整配置（声明式 rule、playbook、用例数与摘要），供秘书与控制面直接读取而无需派发子任务。 */
  inspect(id: string): {
    readonly info: LoadedModuleInfo
    readonly rule?: unknown
    readonly playbook?: unknown
    readonly sections?: Record<string, string>
    readonly casesCount?: number
    readonly markdownBody?: string
    readonly sidecar?: unknown
  } | undefined {
    const entry = this.modules.get(id)
    if (!entry) return undefined
    const manifest = entry.depositPkg?.admission.admitted ? entry.depositPkg.admission.manifest : undefined
    const sections = entry.depositPkg?.admission.admitted ? entry.depositPkg.admission.sections : undefined
    return {
      info: entry.info,
      ...(manifest?.rule ? { rule: manifest.rule } : {}),
      ...(manifest?.playbook ? { playbook: manifest.playbook } : {}),
      ...(sections ? { sections: { ...sections } } : {}),
      ...(entry.depositPkg ? { casesCount: entry.depositPkg.cases.length } : {}),
      ...(entry.markdownBody ? { markdownBody: entry.markdownBody } : {}),
      ...(entry.sidecar ? { sidecar: entry.sidecar.manifest } : {}),
    }
  }

  getDepositManifest(id: string) {
    const pkg = this.modules.get(id)?.depositPkg
    return pkg?.admission.admitted ? pkg.admission.manifest : undefined
  }

  /** 安全删除用户自建模块（严禁删除内置沉淀包或可写目录之外的文件）。 */
  remove(id: string): Promise<{ readonly ok: boolean; readonly reason?: string; readonly items?: LoadedModuleInfo[] }> {
    return this.enqueue(async () => {
      const entry = this.modules.get(id)
      if (!entry) return { ok: false, reason: `模块不存在: ${id}` }
      if (entry.info.builtin) return { ok: false, reason: `内置沉淀包 "${id}" 禁止删除，请改为设置 stage="disabled"` }
      const writableRoot = this.getModuleDirs()[0]
      if (!writableRoot) return { ok: false, reason: '未配置可写模块目录' }
      const target = entry.depositDir ?? (basename(entry.info.path) === 'SKILL.md' || basename(entry.info.path) === 'module.json' ? dirname(entry.info.path) : entry.info.path)
      const rel = relative(resolve(writableRoot), resolve(target))
      if (!rel || rel.startsWith('..') || rel.includes('..')) {
        return { ok: false, reason: `模块 "${id}" 不在用户可写目录内，禁止删除` }
      }
      rmSync(target, { recursive: true, force: true })
      const overrides = this.stageOverrides()
      if (id in overrides) { delete overrides[id]; this.opts.store.setRaw(KV_MODULE_STAGES, overrides) }
      const items = await this.reloadUnlocked()
      return { ok: true, items }
    })
  }

  /** 渐进式阶段切换：进入 observe/shadow/active/disabled 零阻力；晋升 enforce 强制要求红绿 cases 通过。 */
  setStage(id: string, nextStage: ModuleStage): Promise<{ readonly ok: boolean; readonly module?: LoadedModuleInfo; readonly reason?: string }> {
    return this.enqueue(async () => {
      const entry = this.modules.get(id)
      if (!entry) return { ok: false, reason: `模块不存在: ${id}` }
      if (entry.info.error && nextStage !== 'disabled') return { ok: false, reason: `模块存在加载错误，禁止启用: ${entry.info.error}` }

      if (nextStage === 'enforce') {
        if (entry.depositDir) {
          const pkg = await loadDepositPackage(entry.depositDir)
          if (!pkg.admission.admitted) return { ok: false, reason: '沉淀包未通过机器准入，禁止晋升 enforce' }
          if (pkg.admission.manifest.rule || pkg.admission.manifest.kind === 'standing-order') {
            const compiled = compileDeclarativeEntry(pkg.admission.manifest)
            const report = await runDepositCases(compiled, pkg.cases)
            if (!report.ok || !report.mutationPassed) return { ok: false, reason: `红绿用例或变异检查未通过 (${report.passed}/${report.total})` }
          } else if (pkg.cases.length === 0) {
            return { ok: false, reason: `沉淀包 "${id}" 缺少红绿用例，禁止晋升 enforce` }
          }
        } else if (!entry.info.hasCases) {
          return { ok: false, reason: `模块 "${id}" 缺少红绿用例目录 (cases/)，仅允许 shadow / observe / active，禁止晋升为 enforce 硬门禁` }
        }
      }

      this.saveStageOverride(id, nextStage)
      entry.info = { ...entry.info, stage: nextStage }
      return { ok: true, module: entry.info }
    })
  }

  /** 为单次会话/任务组装热插拔运行时绑定（内联包装扩展 + .ts 扩展路径 + SKILL.md 路径）。 */
  buildBindings(ctx: Omit<BuildBindingsInput, 'modules' | 'recordMetric'> = {}): ModuleRuntimeBindings {
    return buildModuleBindings({
      modules: this.modules.values(),
      recordMetric: m => this.recordMetric(m),
      ...ctx,
    })
  }
}
