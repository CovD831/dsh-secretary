/** 统一 Skill 注册与按需发现器：按 工作区 > 托管 > 显式导入 分层发现，支持按任务模式隔离与只读白名单读取。 */
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, relative, resolve } from 'node:path'
import { loadSkillsFromDir, type Skill } from '@earendil-works/pi-coding-agent'
import { redactValue } from '../spine/redact.ts'
import type { StateStore } from '../storage/state-store.ts'
import { filterSkillPathsForMode } from './worker-context.ts'

export type SkillSourceKind = 'workspace' | 'managed' | 'imported'

export interface StoredSkillConfig {
  readonly disabledNames: readonly string[]
  readonly importedDirs: readonly string[]
}

export interface DiscoveredSkillView {
  readonly name: string
  readonly description: string
  readonly dir: string
  readonly filePath: string
  readonly source: SkillSourceKind
  readonly enabled: boolean
  readonly disableModelInvocation: boolean
}

export type HostSkillOrigin = 'agents' | 'claude' | 'codex' | 'gemini' | 'agy'

export interface HostSkillCandidate {
  readonly name: string
  readonly description: string
  readonly dir: string
  readonly origin: HostSkillOrigin
  readonly alreadyImported: boolean
}

export interface SkillRegistryOptions {
  readonly stateDir: string
  readonly store: StateStore
  readonly getModuleSkillPaths?: () => readonly string[]
  readonly homeDir?: string
}

const KV_SKILL_CONFIG = 'v4-skill-config'
const httpErr = (statusCode: number, msg: string) => Object.assign(new Error(msg), { statusCode })

function safeCanon(p: string): string {
  try { return realpathSync(p) } catch { return resolve(p) }
}

function isSameOrInside(baseDir: string, targetPath: string): boolean {
  if (!baseDir) return false
  const rel = relative(safeCanon(baseDir), safeCanon(targetPath)).replace(/\\/g, '/')
  return rel === '' || (!rel.startsWith('..') && !rel.startsWith('/'))
}

function isSensitiveHostDir(dirPath: string, home: string): boolean {
  const canon = safeCanon(dirPath)
  for (const s of ['.dsh', '.ssh', '.aws', '.pi', '.gnupg']) {
    if (isSameOrInside(join(home, s), canon)) return true
  }
  return false
}

export class SkillRegistry {
  private readonly home: string

  constructor(private readonly opts: SkillRegistryOptions) {
    this.home = opts.homeDir ?? homedir()
  }

  private loadConfig(): StoredSkillConfig {
    const raw = this.opts.store.getRaw<Partial<StoredSkillConfig>>(KV_SKILL_CONFIG)
    return {
      disabledNames: Array.isArray(raw?.disabledNames) ? raw.disabledNames.filter((x): x is string => typeof x === 'string') : [],
      importedDirs: Array.isArray(raw?.importedDirs) ? raw.importedDirs.filter((x): x is string => typeof x === 'string') : [],
    }
  }

  private saveConfig(cfg: StoredSkillConfig): StoredSkillConfig {
    const normalized: StoredSkillConfig = {
      disabledNames: [...new Set(cfg.disabledNames.map(s => s.trim()).filter(Boolean))].sort(),
      importedDirs: [...new Set(cfg.importedDirs.map(d => safeCanon(d)))],
    }
    this.opts.store.setRaw(KV_SKILL_CONFIG, normalized)
    return normalized
  }

  private scanDirSkills(dir: string, source: SkillSourceKind): Array<{ readonly skill: Skill; readonly source: SkillSourceKind }> {
    const abs = safeCanon(dir)
    if (!existsSync(abs)) return []
    const res = loadSkillsFromDir({ dir: abs, source: source === 'workspace' ? 'project' : 'path' })
    return res.skills.map(skill => ({ skill, source }))
  }

  /** 按 工作区(.agents/.claude) > 托管(<stateDir>/skills+modules) > 显式导入 顺序发现，同名先胜出。 */
  listForWorkspace(workDir?: string): DiscoveredSkillView[] {
    const cfg = this.loadConfig()
    const disabled = new Set(cfg.disabledNames)
    const buckets: Array<readonly { readonly skill: Skill; readonly source: SkillSourceKind }[]> = []

    if (workDir && existsSync(workDir)) {
      buckets.push(this.scanDirSkills(join(workDir, '.agents', 'skills'), 'workspace'))
      buckets.push(this.scanDirSkills(join(workDir, '.claude', 'skills'), 'workspace'))
    }

    buckets.push(this.scanDirSkills(join(this.opts.stateDir, 'skills'), 'managed'))
    for (const modSkillDir of this.opts.getModuleSkillPaths?.() ?? []) {
      buckets.push(this.scanDirSkills(modSkillDir, 'managed'))
    }
    for (const impDir of cfg.importedDirs) {
      buckets.push(this.scanDirSkills(impDir, 'imported'))
    }

    const seen = new Set<string>()
    const out: DiscoveredSkillView[] = []
    for (const list of buckets) {
      for (const { skill, source } of list) {
        if (seen.has(skill.name)) continue
        seen.add(skill.name)
        out.push({
          name: skill.name,
          description: skill.description,
          dir: safeCanon(skill.baseDir),
          filePath: safeCanon(skill.filePath),
          source,
          enabled: !disabled.has(skill.name),
          disableModelInvocation: skill.disableModelInvocation,
        })
      }
    }
    return out
  }

  /** 为单次 Pi 会话解析允许加载的 Skill 路径与沙箱外可读目录（工作区内路径无需列入 extraReadDirs）。 */
  resolveForSession(input: { readonly workDir: string; readonly mode: 'readonly' | 'coding' }): {
    readonly skillPaths: readonly string[]
    readonly extraReadDirs: readonly string[]
  } {
    const active = this.listForWorkspace(input.workDir).filter(s => s.enabled)
    const loadTargets = active.map(s => (basename(s.filePath) === 'SKILL.md' ? s.dir : s.filePath))
    const allowedTargets = new Set(filterSkillPathsForMode(loadTargets, input.mode))
    const kept = active.filter(s => allowedTargets.has(basename(s.filePath) === 'SKILL.md' ? s.dir : s.filePath))
    const skillPaths = [...new Set(kept.map(s => (basename(s.filePath) === 'SKILL.md' ? s.dir : s.filePath)))]
    const extraReadDirs = [...new Set(kept.map(s => s.dir).filter(d => !isSameOrInside(input.workDir, d)))]
    return { skillPaths, extraReadDirs }
  }

  setSkillEnabled(name: string, enabled: boolean): StoredSkillConfig {
    const clean = name.trim()
    if (!clean) throw httpErr(400, 'Skill 名称不能为空')
    const cfg = this.loadConfig()
    const nextDisabled = enabled
      ? cfg.disabledNames.filter(n => n !== clean)
      : [...cfg.disabledNames, clean]
    return this.saveConfig({ ...cfg, disabledNames: nextDisabled })
  }

  importSkillDir(rawDir: string): DiscoveredSkillView {
    const trimmed = rawDir.trim()
    if (!trimmed) throw httpErr(400, 'Skill 目录路径不能为空')
    const abs = safeCanon(trimmed)
    if (isSensitiveHostDir(abs, this.home)) throw httpErr(403, '禁止导入受保护敏感宿主目录下的路径')
    if (!existsSync(abs) || !statSync(abs).isDirectory()) throw httpErr(400, `Skill 目录不存在: ${rawDir}`)
    if (!existsSync(join(abs, 'SKILL.md'))) throw httpErr(400, '指定目录缺少有效的 SKILL.md 文件')
    const parsed = loadSkillsFromDir({ dir: abs, source: 'path' }).skills
    if (parsed.length === 0) throw httpErr(400, 'SKILL.md 缺少有效的 name / description 前置元数据')
    const cfg = this.loadConfig()
    this.saveConfig({ ...cfg, importedDirs: [...cfg.importedDirs, abs] })
    const s = parsed[0]!
    return {
      name: s.name,
      description: s.description,
      dir: safeCanon(s.baseDir),
      filePath: safeCanon(s.filePath),
      source: 'imported',
      enabled: !cfg.disabledNames.includes(s.name),
      disableModelInvocation: s.disableModelInvocation,
    }
  }

  removeImportedDir(rawDir: string): { readonly ok: boolean; readonly importedDirs: readonly string[] } {
    const target = safeCanon(rawDir.trim())
    const cfg = this.loadConfig()
    const filtered = cfg.importedDirs.filter(d => safeCanon(d) !== target)
    const saved = this.saveConfig({ ...cfg, importedDirs: filtered })
    return { ok: filtered.length !== cfg.importedDirs.length, importedDirs: saved.importedDirs }
  }

  /** 仅用于管理端显式扫描本机候选目录，绝不在 Worker 运行时自动隐式注入。 */
  discoverHostSkills(): HostSkillCandidate[] {
    const cfg = this.loadConfig()
    const imported = new Set(cfg.importedDirs.map(safeCanon))
    const roots: Array<{ readonly dir: string; readonly origin: HostSkillOrigin }> = [
      { dir: join(this.home, '.agents', 'skills'), origin: 'agents' },
      { dir: join(this.home, '.claude', 'skills'), origin: 'claude' },
      { dir: join(this.home, '.codex', 'skills'), origin: 'codex' },
      { dir: join(this.home, '.gemini', 'config', 'skills'), origin: 'gemini' },
      { dir: join(this.home, '.gemini', 'antigravity', 'skills'), origin: 'agy' },
    ]
    const seenDir = new Set<string>()
    const out: HostSkillCandidate[] = []
    for (const { dir, origin } of roots) {
      if (!existsSync(dir)) continue
      for (const ent of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (!ent.isDirectory() && !ent.isSymbolicLink()) continue
        const candidateDir = safeCanon(join(dir, ent.name))
        if (seenDir.has(candidateDir) || !existsSync(join(candidateDir, 'SKILL.md'))) continue
        seenDir.add(candidateDir)
        const parsed = loadSkillsFromDir({ dir: candidateDir, source: 'path' }).skills[0]
        if (!parsed) continue
        out.push({
          name: parsed.name,
          description: parsed.description,
          dir: candidateDir,
          origin,
          alreadyImported: imported.has(candidateDir),
        })
      }
    }
    return out
  }

  readSkillContent(name: string, workDir?: string): { readonly ok: boolean; readonly name?: string; readonly source?: SkillSourceKind; readonly content?: string; readonly error?: string } {
    const clean = name.trim()
    if (!clean) return { ok: false, error: 'Skill 名称不能为空' }
    const hit = this.listForWorkspace(workDir).find(s => s.name === clean)
    if (!hit) return { ok: false, error: `未找到 Skill: ${clean}` }
    if (!hit.enabled) return { ok: false, error: `Skill「${clean}」已停用` }
    if (isSensitiveHostDir(hit.filePath, this.home)) return { ok: false, error: '拒绝读取敏感目录 Skill 文件' }
    try {
      const raw = readFileSync(hit.filePath, 'utf8')
      const safe = String(redactValue(raw).value)
      const content = safe.length > 24_000 ? `${safe.slice(0, 24_000)}\n…[truncated]` : safe
      return { ok: true, name: hit.name, source: hit.source, content }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  buildSkillIndexPrompt(workDir: string | undefined, queryText: string, maxItems = 3): string {
    const enabled = this.listForWorkspace(workDir).filter(s => s.enabled && !s.disableModelInvocation)
    if (enabled.length === 0 || maxItems <= 0) return ''
    const tokens = queryText.toLowerCase().split(/[\s,.;:!?/\\()[\]{}"'`]+/).filter(t => t.length >= 2)
    const scored = enabled.map((s, idx) => {
      const hay = `${s.name} ${s.description}`.toLowerCase()
      let score = s.source === 'workspace' ? 1 : 0
      for (const tok of tokens) if (hay.includes(tok)) score += 2
      return { s, score, idx }
    }).sort((a, b) => b.score - a.score || a.idx - b.idx).slice(0, maxItems)
    const lines = scored.map(x => `- ${x.s.name}: ${x.s.description.replace(/\s+/g, ' ').trim().slice(0, 110)}`)
    return `[可用中央技能索引（仅索引不拷贝入库，需要详文请调 skill_read(name)）]\n${lines.join('\n')}`
  }
}
