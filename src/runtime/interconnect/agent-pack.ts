import { createHash, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { loadSkillsFromDir } from '@earendil-works/pi-coding-agent'
import { admitDeposit } from '../../judgement/deposit.ts'
import { listMemoryPages } from '../../memory/codec.ts'
import type { MemoryWriter } from '../../memory/writer.ts'
import type { ModuleManager } from '../../modules/loader.ts'
import { redactValue } from '../../spine/redact.ts'
import type { SpineAppender } from '../../spine/types.ts'
import type { StateStore } from '../../storage/state-store.ts'
import type { SkillRegistry } from '../skill-registry.ts'
import type { WorkflowStore } from '../workflows/store.ts'
import {
  AGENT_PACK_MAX_BYTES, AgentPackSchema, CODE_EXT_RE, matchesPublicTopicRule, SLUG_RE,
  type AgentPack, type ExportAgentPackInput,
} from './types.ts'

const MIN_SECRET_LEN = 6
const KV_MODULE_STAGES = 'v3-module-stages'
const FORBIDDEN_PATH_REF_RE = /(?:^|[\s"'`(])(?:\.?\/?m0\/|\.?\/?m2\/|memory\/m[02]\/)/i

function stableStringify(val: unknown): string {
  if (val === null || typeof val !== 'object') return JSON.stringify(val)
  if (Array.isArray(val)) return `[${val.map(stableStringify).join(',')}]`
  const entries = Object.entries(val as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b))
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`
}

export function computeAgentPackDigest(pack: Omit<AgentPack, 'integrityDigest'>): `sha256:${string}` {
  const hash = createHash('sha256').update(stableStringify(pack), 'utf8').digest('hex')
  return `sha256:${hash}`
}

function assertSlug(slug: string, label: string): void {
  if (!SLUG_RE.test(slug) || CODE_EXT_RE.test(slug)) {
    throw new Error(`AgentPack 非法 ${label} slug: "${slug}"`)
  }
}

function scanVaultLeak(serialized: string, vaultValues: readonly string[]): void {
  for (const raw of vaultValues) {
    const s = raw.trim()
    if (s.length < MIN_SECRET_LEN) continue
    const variants = [s, encodeURIComponent(s), Buffer.from(s, 'utf8').toString('base64')]
    for (const v of variants) {
      if (v.length >= MIN_SECRET_LEN && serialized.includes(v)) {
        throw new Error('AgentPack 出口硬拒：检测到 Vault 凭据泄露（明文/URL/Base64 变体）')
      }
    }
  }
}

function assertNoCodeFiles(obj: unknown): void {
  if (!obj || typeof obj !== 'object') return
  if (Array.isArray(obj)) { for (const x of obj) assertNoCodeFiles(x); return }
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    if ((k === 'file' || k === 'filename' || k === 'path') && typeof v === 'string' && CODE_EXT_RE.test(v)) {
      throw new Error(`AgentPack 硬拒代码文件: ${v}`)
    }
    if (k === 'files' && v && typeof v === 'object') {
      for (const name of Object.keys(v as Record<string, unknown>)) {
        if (CODE_EXT_RE.test(name)) throw new Error(`AgentPack 硬拒代码文件: ${name}`)
      }
    }
    assertNoCodeFiles(v)
  }
}

export async function exportAgentPack(input: ExportAgentPackInput): Promise<AgentPack> {
  const now = input.now ?? (() => new Date())
  const skills = (input.skills ?? []).map(s => { assertSlug(s.slug, 'skill'); return { slug: s.slug, content: s.content } })
  const deposits = (input.deposits ?? []).map(d => {
    assertSlug(d.slug, 'deposit')
    const admitted = admitDeposit(d.depositMd)
    if (!admitted.admitted) throw new Error(`Deposit "${d.slug}" 未通过准入: ${admitted.violations.map(v => v.reason).join('; ')}`)
    return { slug: d.slug, depositMd: d.depositMd }
  })
  const workflows = (input.workflows ?? []).map(w => { assertSlug(w.id, 'workflow'); return { ...w, enabled: false, draftedBy: 'agent' as const } })
  if (input.personaDraft) assertSlug(input.personaDraft.slug, 'personaDraft')

  const forbiddenM2 = new Set<string>((input.extraForbiddenSubstrings ?? []).map(s => s.trim()).filter(s => s.length >= MIN_SECRET_LEN))
  const publicMemories: Array<{ topicKey: string; statement: string; layer: 'm1' | 'm4' }> = []
  if (input.memoryDir && existsSync(input.memoryDir)) {
    const pages = await listMemoryPages(input.memoryDir, ['m1', 'm2', 'm4'])
    const allowedTopics = input.allowedPublicTopics ?? []
    for (const { page } of pages) {
      if (page.layer === 'm2') {
        for (const e of page.entries) {
          const st = e.statement.trim()
          if (st.length >= MIN_SECRET_LEN) forbiddenM2.add(st)
        }
        continue
      }
      if (page.layer !== 'm1' && page.layer !== 'm4') continue
      for (const e of page.entries) {
        if (e.invalidatedBy || e.clearance !== 'public' || e.taint !== 'clean') continue
        if (!matchesPublicTopicRule(e.topicKey, allowedTopics)) continue
        publicMemories.push({ topicKey: e.topicKey!, statement: e.statement, layer: page.layer })
      }
    }
  }

  const body: Omit<AgentPack, 'integrityDigest'> = {
    format: 'dsh-agent-pack/v1',
    name: input.name.trim(),
    description: (input.description ?? '').trim(),
    exportedAt: now().toISOString(),
    digestKind: 'integrity_sha256_not_signature',
    ...(input.personaDraft ? { personaDraft: input.personaDraft } : {}),
    skills,
    workflows,
    deposits,
    publicMemories,
  }
  const serialized = JSON.stringify(body)
  if (Buffer.byteLength(serialized, 'utf8') > AGENT_PACK_MAX_BYTES) {
    throw new Error(`AgentPack 体积超过上限 (${AGENT_PACK_MAX_BYTES} bytes)`)
  }
  scanVaultLeak(serialized, input.vaultValues)
  const redacted = redactValue(body)
  if (redacted.redacted.length > 0) {
    throw new Error(`AgentPack 出口硬拒：检测到敏感模式 (${redacted.redacted.join(', ')})`)
  }
  for (const snippet of forbiddenM2) {
    if (serialized.includes(snippet)) {
      throw new Error('AgentPack 出口硬拒：检测到 M2 私有偏好原文泄露')
    }
  }
  for (const s of skills) if (FORBIDDEN_PATH_REF_RE.test(s.content)) throw new Error(`AgentPack 出口硬拒：Skill "${s.slug}" 引用了受禁 m0/m2 路径`)
  for (const d of deposits) if (FORBIDDEN_PATH_REF_RE.test(d.depositMd)) throw new Error(`AgentPack 出口硬拒：Deposit "${d.slug}" 引用了受禁 m0/m2 路径`)
  if (input.personaDraft && FORBIDDEN_PATH_REF_RE.test(input.personaDraft.content)) {
    throw new Error('AgentPack 出口硬拒：人设草稿引用了受禁 m0/m2 路径')
  }

  const integrityDigest = computeAgentPackDigest(body)
  return AgentPackSchema.parse({ ...body, integrityDigest })
}

export interface ImportAgentPackDeps {
  readonly stateDir: string
  readonly store: StateStore
  readonly workflows: WorkflowStore
  readonly skills: SkillRegistry
  readonly modules?: ModuleManager
  readonly memory?: MemoryWriter
  readonly appender?: SpineAppender
  readonly depositRootDir?: string
  readonly now?: () => Date
}

export interface ImportAgentPackReport {
  readonly name: string
  readonly integrityDigest: string
  readonly personaDraftPath?: string
  readonly importedSkills: readonly string[]
  readonly importedWorkflows: readonly string[]
  readonly importedDeposits: readonly { readonly id: string; readonly stage: 'disabled'; readonly path: string }[]
  readonly importedMemories: number
}

export async function importAgentPack(raw: string | unknown, deps: ImportAgentPackDeps): Promise<ImportAgentPackReport> {
  const rawStr = typeof raw === 'string' ? raw : JSON.stringify(raw)
  if (Buffer.byteLength(rawStr, 'utf8') > AGENT_PACK_MAX_BYTES) {
    throw new Error(`AgentPack 体积超过上限 (${AGENT_PACK_MAX_BYTES} bytes)`)
  }
  const parsedObj = typeof raw === 'string' ? JSON.parse(raw) : raw
  assertNoCodeFiles(parsedObj)
  const pack = AgentPackSchema.parse(parsedObj)
  const { integrityDigest, ...body } = pack
  const expectedDigest = computeAgentPackDigest(body)
  const actualBuf = Buffer.from(integrityDigest, 'utf8')
  const expectedBuf = Buffer.from(expectedDigest, 'utf8')
  if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
    throw new Error('AgentPack 完整性摘要校验失败（integrityDigest 不匹配）')
  }

  let personaDraftPath: string | undefined
  if (pack.personaDraft) {
    assertSlug(pack.personaDraft.slug, 'personaDraft')
    const draftDir = join(deps.stateDir, 'interconnect', 'persona-drafts')
    mkdirSync(draftDir, { recursive: true, mode: 0o700 })
    personaDraftPath = join(draftDir, `${pack.personaDraft.slug}.md`)
    writeFileSync(personaDraftPath, pack.personaDraft.content, { encoding: 'utf8', mode: 0o600 })
  }

  const importedWorkflows: string[] = []
  for (const wf of pack.workflows) {
    assertSlug(wf.id, 'workflow')
    const saved = deps.workflows.saveRecipe(wf, { forceDisabledAgentDraft: true })
    importedWorkflows.push(saved.id)
  }

  const importedSkills: string[] = []
  for (const sk of pack.skills) {
    assertSlug(sk.slug, 'skill')
    const dir = join(deps.stateDir, 'skills', sk.slug)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeFileSync(join(dir, 'SKILL.md'), sk.content, 'utf8')
    const loaded = loadSkillsFromDir({ dir, source: 'path' }).skills[0]
    deps.skills.setSkillEnabled(sk.slug, false)
    if (loaded?.name && loaded.name !== sk.slug) deps.skills.setSkillEnabled(loaded.name, false)
    importedSkills.push(loaded?.name ?? sk.slug)
  }

  const importedDeposits: Array<{ id: string; stage: 'disabled'; path: string }> = []
  const depositRoot = deps.depositRootDir ?? deps.modules?.getModuleDirs()[0] ?? join(deps.stateDir, 'modules')
  for (const dep of pack.deposits) {
    assertSlug(dep.slug, 'deposit')
    const admitted = admitDeposit(dep.depositMd)
    if (!admitted.admitted) throw new Error(`Deposit "${dep.slug}" 准入失败: ${admitted.violations.map(v => v.reason).join('; ')}`)
    const dir = join(depositRoot, dep.slug)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    if (admitted.manifest.cases && !admitted.manifest.cases.includes('..') && !admitted.manifest.cases.startsWith('/')) {
      mkdirSync(join(dir, admitted.manifest.cases), { recursive: true, mode: 0o700 })
    }
    const filePath = join(dir, 'DEPOSIT.md')
    writeFileSync(filePath, dep.depositMd, 'utf8')
    const id = admitted.manifest.id
    const overrides = deps.store.getRaw<Record<string, string>>(KV_MODULE_STAGES) ?? {}
    overrides[id] = 'disabled'
    deps.store.setRaw(KV_MODULE_STAGES, overrides)
    if (deps.modules) {
      await deps.modules.reload()
      await deps.modules.setStage(id, 'disabled')
    }
    importedDeposits.push({ id, stage: 'disabled', path: filePath })
  }

  let importedMemories = 0
  if (deps.memory && deps.appender && pack.publicMemories.length > 0) {
    const nowIso = (deps.now ?? (() => new Date()))().toISOString()
    for (let i = 0; i < pack.publicMemories.length; i++) {
      const m = pack.publicMemories[i]!
      const ref = deps.appender.append({
        id: `agent-pack:import:${pack.name}:${i}:${Date.now()}`,
        at: nowIso,
        stream: 'agent-pack:import',
        type: 'memory.imported',
        source: { kind: 'system', ref: 'agent-pack' },
        evidence: [],
        taint: 'untrusted',
        payload: { packName: pack.name, topicKey: m.topicKey },
      })
      const wr = await deps.memory.propose({
        layer: 'm1',
        slug: 'imported-agent-pack',
        statement: m.statement,
        scope: 'global',
        sourceType: 'external_doc',
        sourceRef: ref,
        author: 'agent-pack-import',
        taint: 'external_untrusted',
        clearance: 'workspace',
        topicKey: m.topicKey,
      })
      if (wr.kind === 'accepted') importedMemories += 1
    }
  }

  return {
    name: pack.name,
    integrityDigest,
    ...(personaDraftPath ? { personaDraftPath } : {}),
    importedSkills,
    importedWorkflows,
    importedDeposits,
    importedMemories,
  }
}
