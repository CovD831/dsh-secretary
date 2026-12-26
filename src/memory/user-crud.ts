/** 用户直改记忆 CRUD 与 M6 冲突采纳真替换闭环（保持 writer.ts 瘦身与双时态溯源）。 */
import { createHash, randomUUID } from 'node:crypto'
import type { SpineAppender, SourceRef } from '../spine/types.ts'
import { listMemoryPages, readMemoryPage } from './codec.ts'
import { writeUserDirectMemory } from './lifecycle.ts'
import type {
  AttentionItem, Clearance, FactLayer, FactPage, LedgerPage, M2Kind,
  MemoryEntry, MemoryPageTarget, MemoryScope, WriteResult,
} from './types.ts'
import type { MemoryWriter } from './writer.ts'

export type FactTarget = Omit<MemoryPageTarget, 'layer'> & { layer: FactLayer }
export interface UserCrudDeps {
  readonly memoryDir: string; readonly writer: MemoryWriter; readonly appender: SpineAppender; readonly now?: () => Date
}
export interface FoundFactEntry { readonly relPath: string; readonly target: FactTarget; readonly entry: MemoryEntry }
export type CrudFail = { readonly ok: false; readonly status: 400 | 404; readonly error: string; readonly code?: string; readonly writeResult?: WriteResult }

const FACT_LAYERS: readonly FactLayer[] = ['m1', 'm2', 'm3', 'm4']
const CONFLICT_QUESTION_RE = /vs\s*新提议「([\s\S]+)」$/u
const isFactLayer = (v: unknown): v is FactLayer => v === 'm1' || v === 'm2' || v === 'm3' || v === 'm4'
const isClearance = (v: unknown): v is Clearance => v === 'private' || v === 'workspace' || v === 'public'
const trimStr = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')
const normStmt = (s: string): string => s.trim().replace(/\s+/g, ' ').toLowerCase()
const slugForStatement = (s: string): string => `user-${createHash('sha1').update(s.trim()).digest('hex').slice(0, 10)}`

export function parseTargetFromRelPath(relPath: string): FactTarget | undefined {
  const norm = relPath.replace(/\\/g, '/')
  if (norm === 'm2/profile.md') return { layer: 'm2' }
  if (norm === 'm4/patterns.md') return { layer: 'm4' }
  const m1 = /^m1\/([^/]+)\.md$/.exec(norm)
  if (m1) return { layer: 'm1', slug: m1[1]! }
  const m3 = /^m3\/([^/]+)\/([^/]+)\.md$/.exec(norm)
  return m3 ? { layer: 'm3', workspaceKey: m3[1]!, slug: m3[2]! } : undefined
}

export function extractConflictProposedStatement(item: Pick<AttentionItem, 'proposedStatement' | 'question'>, override?: string): string {
  return trimStr(override) || trimStr(item.proposedStatement) || trimStr(CONFLICT_QUESTION_RE.exec(item.question)?.[1])
}

async function hasDuplicateActiveStatement(
  memoryDir: string,
  layer: FactLayer,
  scope: MemoryScope,
  statement: string,
  nowMs: number,
  excludeId?: string,
): Promise<boolean> {
  const targetNorm = normStmt(statement)
  for (const { page } of await listMemoryPages(memoryDir, [layer])) {
    if (page.layer === 'm6') continue
    for (const e of (page as FactPage).entries) {
      if (!e.invalidatedBy && (!e.validTo || Date.parse(e.validTo) > nowMs) && e.id !== excludeId && e.scope === scope && normStmt(e.statement) === targetNorm) {
        return true
      }
    }
  }
  return false
}

export async function findFactEntriesByIds(memoryDir: string, ids: ReadonlySet<string>): Promise<FoundFactEntry[]> {
  if (ids.size === 0) return []
  const pages = await listMemoryPages(memoryDir, FACT_LAYERS)
  const hits: FoundFactEntry[] = []
  for (const item of pages) {
    if (item.page.layer === 'm6') continue
    const target = parseTargetFromRelPath(item.relPath)
    if (!target) continue
    for (const entry of (item.page as FactPage).entries) if (ids.has(entry.id)) hits.push({ relPath: item.relPath, target, entry })
  }
  return hits
}

export async function findFactEntry(memoryDir: string, entryId: string): Promise<FoundFactEntry | undefined> {
  return (await findFactEntriesByIds(memoryDir, new Set([entryId])))[0]
}

export async function findFactEntryTarget(memoryDir: string, entryId: string): Promise<FactTarget | undefined> {
  return (await findFactEntry(memoryDir, entryId))?.target
}

async function writeDirectFact(
  deps: UserCrudDeps,
  input: {
    readonly statement: string; readonly layer: FactLayer; readonly scope?: MemoryScope; readonly workspaceKey?: string
    readonly slug?: string; readonly topicKey?: string; readonly m2Kind?: M2Kind; readonly resident?: boolean; readonly clearance?: Clearance; readonly invalidationReason?: string
  },
): Promise<{ readonly sourceRef: SourceRef; readonly writeResult: WriteResult; readonly tombstonedIds: readonly string[] }> {
  const nowDate = (deps.now ?? (() => new Date()))()
  if (input.layer === 'm4') {
    const sourceRef = deps.appender.append({
      id: `mem:user_ruling:${randomUUID().slice(0, 12)}`, at: nowDate.toISOString(),
      stream: 'memory:m4', type: 'memory.user_direct', source: { kind: 'human', ref: 'user' }, evidence: [], taint: 'trusted',
      payload: { layer: 'm4', scope: 'global', statement: input.statement.trim(), overrideTombstone: true },
    })
    const writeResult = await deps.writer.propose({
      layer: 'm4', statement: input.statement, scope: 'global', sourceType: 'user_ruling', sourceRef,
      author: 'user', taint: 'clean', confidence: 'stated', overrideTombstone: true,
      ...(input.topicKey ? { topicKey: input.topicKey } : {}), ...(input.resident !== undefined ? { resident: input.resident } : {}),
      ...(input.clearance ? { clearance: input.clearance } : {}), ...(input.invalidationReason ? { invalidationReason: input.invalidationReason } : {}),
    })
    return { sourceRef, writeResult, tombstonedIds: writeResult.kind === 'accepted' ? writeResult.supersededIds : [] }
  }
  const slug = input.layer === 'm1' || input.layer === 'm3' ? (input.slug || slugForStatement(input.statement)) : undefined
  return writeUserDirectMemory(deps.writer, deps.appender, {
    statement: input.statement, layer: input.layer, overrideTombstone: true, now: nowDate,
    ...(input.scope ? { scope: input.scope } : {}), ...(input.workspaceKey ? { workspaceKey: input.workspaceKey } : {}),
    ...(slug ? { slug } : {}), ...(input.topicKey ? { topicKey: input.topicKey } : {}),
    ...(input.m2Kind ? { m2Kind: input.m2Kind } : {}), ...(input.resident !== undefined ? { resident: input.resident } : {}),
    ...(input.clearance ? { clearance: input.clearance } : {}), ...(input.invalidationReason ? { invalidationReason: input.invalidationReason } : {}),
  })
}

export async function createUserMemoryEntry(
  deps: UserCrudDeps,
  input: { readonly statement?: string; readonly layer?: string; readonly workspaceKey?: string; readonly resident?: boolean; readonly clearance?: string },
): Promise<CrudFail | { readonly ok: true; readonly entryId: string; readonly result: WriteResult }> {
  const statement = trimStr(input.statement)
  if (!statement) return { ok: false, status: 400, error: 'statement 不能为空' }
  const layer = input.layer ?? 'm2'
  if (!isFactLayer(layer)) return { ok: false, status: 400, error: 'layer 必须为 m1 / m2 / m3 / m4' }
  if (input.clearance !== undefined && !isClearance(input.clearance)) {
    return { ok: false, status: 400, error: 'clearance 必须为 private / workspace / public' }
  }
  if (input.workspaceKey !== undefined && input.workspaceKey !== null && typeof input.workspaceKey !== 'string') {
    return { ok: false, status: 400, error: 'workspaceKey 必须为字符串' }
  }
  const workspaceKey = trimStr(input.workspaceKey) || undefined
  if (layer === 'm3' && !workspaceKey) return { ok: false, status: 400, error: '写入 m3 必须提供 workspaceKey' }
  const scope: MemoryScope = layer === 'm3' ? `workspace:${workspaceKey}` : 'global'
  const nowMs = (deps.now ?? (() => new Date()))().getTime()
  if (await hasDuplicateActiveStatement(deps.memoryDir, layer, scope, statement, nowMs)) {
    return { ok: false, status: 400, error: '已存在相同有效记忆，无需重复添加', code: 'duplicate-active-statement' }
  }
  const { writeResult } = await writeDirectFact(deps, {
    statement, layer, resident: input.resident ?? (layer === 'm2'),
    ...(input.clearance ? { clearance: input.clearance } : {}), ...(workspaceKey ? { workspaceKey } : {}),
  })
  if (writeResult.kind !== 'accepted') return { ok: false, status: 400, error: writeResult.detail, code: writeResult.reason, writeResult }
  return { ok: true, entryId: writeResult.entry.id, result: writeResult }
}

export async function editUserMemoryEntry(
  deps: UserCrudDeps,
  entryId: string,
  input: { readonly statement?: string; readonly layer?: string; readonly resident?: boolean },
): Promise<CrudFail | { readonly ok: true; readonly entryId: string; readonly previousId: string; readonly result: WriteResult }> {
  const statement = trimStr(input.statement)
  if (!statement) return { ok: false, status: 400, error: 'statement 不能为空' }
  const found = await findFactEntry(deps.memoryDir, entryId)
  if (!found) return { ok: false, status: 404, error: `未找到记忆条目: ${entryId}` }
  const layer = input.layer ?? found.target.layer
  if (!isFactLayer(layer)) return { ok: false, status: 400, error: 'layer 必须为 m1 / m2 / m3 / m4' }
  const workspaceKey = layer === 'm3' ? (found.target.workspaceKey ?? (found.entry.scope.startsWith('workspace:') ? found.entry.scope.slice(10) : undefined)) : undefined
  if (layer === 'm3' && !workspaceKey) return { ok: false, status: 400, error: '迁移到 m3 需要原条目具备 workspaceKey' }
  const scope: MemoryScope = layer === 'm3' ? `workspace:${workspaceKey}` : layer === 'm1' && found.entry.scope.startsWith('person:') ? found.entry.scope : 'global'
  const nowMs = (deps.now ?? (() => new Date()))().getTime()
  if (await hasDuplicateActiveStatement(deps.memoryDir, layer, scope, statement, nowMs, entryId)) {
    return { ok: false, status: 400, error: '已存在相同有效记忆，无需重复添加', code: 'duplicate-active-statement' }
  }
  const slug = layer === 'm1' || layer === 'm3' ? (found.target.slug ?? slugForStatement(statement)) : undefined
  const written = await writeDirectFact(deps, {
    statement, layer, scope, resident: input.resident ?? Boolean(found.entry.resident), invalidationReason: 'user-edited',
    ...(workspaceKey ? { workspaceKey } : {}), ...(slug ? { slug } : {}),
    ...(found.entry.topicKey ? { topicKey: found.entry.topicKey } : {}), ...(found.entry.m2Kind ? { m2Kind: found.entry.m2Kind } : {}),
  })
  if (written.writeResult.kind !== 'accepted') {
    return { ok: false, status: 400, error: written.writeResult.detail, code: written.writeResult.reason, writeResult: written.writeResult }
  }
  if (!written.tombstonedIds.includes(entryId) && !found.entry.invalidatedBy) {
    await deps.writer.tombstone({ target: found.target, entryId, sourceRef: written.sourceRef, author: 'user', reason: 'user-edited' })
  }
  return { ok: true, entryId: written.writeResult.entry.id, previousId: entryId, result: written.writeResult }
}

export async function approveConflictAttention(
  deps: UserCrudDeps,
  attentionId: string,
  overrideStatement?: string,
): Promise<CrudFail | { readonly ok: true; readonly item: AttentionItem; readonly commit?: string; readonly updatedFacts: boolean; readonly entryId?: string; readonly tombstonedIds?: readonly string[] }> {
  const ledger = await readMemoryPage(deps.memoryDir, 'm6/ledger.md')
  const item = ledger?.layer === 'm6' ? (ledger as LedgerPage).items.find(i => i.id === attentionId) : undefined
  if (item?.status === 'approved') return { ok: true, item, updatedFacts: false }
  const proposed = item?.kind === 'conflict' ? extractConflictProposedStatement(item, overrideStatement) : ''
  const oldEntries = item?.kind === 'conflict' ? await findFactEntriesByIds(deps.memoryDir, new Set(item.conflictingEntryIds ?? [])) : []
  if (!item || item.kind !== 'conflict' || oldEntries.length === 0 || !proposed) {
    return { ok: true, ...(await deps.writer.transitionAttention({ id: attentionId, action: 'approve' }, 'user')), updatedFacts: false }
  }
  const first = oldEntries[0]!
  const written = await writeDirectFact(deps, {
    statement: proposed, layer: first.target.layer, scope: first.entry.scope, invalidationReason: 'superseded-by-conflict-approval',
    ...(first.target.workspaceKey ? { workspaceKey: first.target.workspaceKey } : {}), ...(first.target.slug ? { slug: first.target.slug } : {}),
    ...(first.entry.topicKey ? { topicKey: first.entry.topicKey } : {}), ...(first.entry.m2Kind ? { m2Kind: first.entry.m2Kind } : {}),
    ...(first.entry.resident !== undefined ? { resident: first.entry.resident } : {}),
  })
  if (written.writeResult.kind !== 'accepted') {
    return { ok: false, status: 400, error: written.writeResult.detail, code: written.writeResult.reason, writeResult: written.writeResult }
  }
  const tombstoned = new Set(written.tombstonedIds)
  for (const old of oldEntries) {
    if (!tombstoned.has(old.entry.id) && !old.entry.invalidatedBy) {
      await deps.writer.tombstone({ target: old.target, entryId: old.entry.id, sourceRef: written.sourceRef, author: 'user', reason: 'superseded-by-conflict-approval' })
      tombstoned.add(old.entry.id)
    }
  }
  const attRes = await deps.writer.transitionAttention({ id: attentionId, action: 'approve' }, 'user')
  return { ok: true, ...attRes, updatedFacts: true, entryId: written.writeResult.entry.id, tombstonedIds: [...tombstoned] }
}
