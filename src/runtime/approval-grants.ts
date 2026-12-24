/** 三档审批作用域记忆（once / thread / persistent）：动作指纹归一化、安全上限钳制、M0 审计与一键撤销。 */
import { randomUUID } from 'node:crypto'
import type { SpineAppender } from '../spine/types.ts'
import type { StateStore } from '../storage/state-store.ts'
import type { RuntimeEventBus } from './event-bus.ts'

export type ApprovalGrantScope = 'once' | 'thread' | 'persistent'

export interface ApprovalGrant {
  readonly id: string
  readonly scope: 'thread' | 'persistent'
  readonly grantKey: string
  readonly label: string
  readonly toolName: string
  readonly taskId?: string
  readonly workspaceId?: string
  readonly createdAt: string
  readonly lastUsedAt?: string
  readonly hitCount: number
}

export interface GrantEligibility {
  readonly grantKey?: string
  readonly label: string
  readonly maxScope: ApprovalGrantScope
  readonly reason?: string
}

const KV_APPROVAL_GRANTS = 'v4-approval-grants'
const MAX_PERSISTENT_GRANTS = 120
const COMPOUND_SHELL_RE = /[;&|`\n\r]|\$\(|[<>]/
const SAFE_TOKEN_RE = /^[A-Za-z0-9@._:/-]+$/
const SCOPE_RANK: Record<ApprovalGrantScope, number> = { once: 0, thread: 1, persistent: 2 }

function extractCommandPrefix(rawCommand: string): { readonly key: string; readonly label: string } | undefined {
  const cmd = rawCommand.trim()
  if (!cmd || COMPOUND_SHELL_RE.test(cmd)) return undefined
  const tokens = cmd.split(/\s+/).filter(Boolean)
  if (!tokens.length) return undefined
  let idx = 0
  while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx]!)) idx += 1
  const first = tokens[idx]
  if (!first || !SAFE_TOKEN_RE.test(first)) return undefined
  const bin = (first.split('/').pop() || first).toLowerCase()
  if (!bin || bin === 'sh' || bin === 'bash' || bin === 'zsh' || bin === 'eval' || bin === 'exec') return undefined
  const next = tokens[idx + 1]
  const sub = next && !next.startsWith('-') && !next.includes('..') && !next.includes('/') && SAFE_TOKEN_RE.test(next)
    ? next.toLowerCase()
    : ''
  const phrase = sub ? `${bin} ${sub}` : bin
  return { key: `bash:${phrase}`, label: `命令 ${phrase}` }
}

/** 计算审批动作指纹与最高允许记忆档位：硬红线禁记忆、复合 Shell 禁记忆、扣费/算力禁跨会话永久放行。 */
export function deriveGrantEligibility(input: {
  readonly toolName: string
  readonly args: unknown
  readonly hardRedline: boolean
  readonly isSpend: boolean
  readonly workspaceId?: string
}): GrantEligibility {
  const tool = input.toolName.trim()
  if (input.hardRedline) {
    return { label: tool, maxScope: 'once', reason: '硬红线动作仅允许单次确认' }
  }
  const maxScope: ApprovalGrantScope = input.isSpend ? 'thread' : 'persistent'
  if (tool === 'bash' || tool === 'powershell') {
    const cmd = input.args && typeof input.args === 'object' && typeof (input.args as { command?: unknown }).command === 'string'
      ? (input.args as { command: string }).command
      : ''
    const pref = extractCommandPrefix(cmd)
    if (!pref) {
      return { label: '复合或动态 Shell 命令', maxScope: 'once', reason: '含管道/串联/重定向或动态解释器的命令仅允许单次确认' }
    }
    return {
      grantKey: pref.key,
      label: pref.label,
      maxScope,
      ...(input.isSpend ? { reason: '扣费/算力操作仅限本会话有效，禁跨会话永久授权' } : {}),
    }
  }
  const wsScope = input.workspaceId ?? 'local'
  if (tool === 'edit' || tool === 'write' || tool === 'apply_patch') {
    return { grantKey: `${tool}:${wsScope}`, label: `${tool}（${wsScope}）`, maxScope }
  }
  return { grantKey: `tool:${tool}:${wsScope}`, label: `${tool}（${wsScope}）`, maxScope }
}

export class ApprovalGrantStore {
  private readonly threadGrants = new Map<string, ApprovalGrant>()

  constructor(
    private readonly store: StateStore,
    private readonly appender: SpineAppender,
    private readonly bus: RuntimeEventBus,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private loadPersistent(): ApprovalGrant[] {
    return this.store.getRaw<ApprovalGrant[]>(KV_APPROVAL_GRANTS) ?? []
  }

  private savePersistent(items: readonly ApprovalGrant[]): void {
    const trimmed = items.length > MAX_PERSISTENT_GRANTS ? items.slice(-MAX_PERSISTENT_GRANTS) : [...items]
    this.store.setRaw(KV_APPROVAL_GRANTS, trimmed)
  }

  list(): ApprovalGrant[] {
    return [...this.threadGrants.values(), ...this.loadPersistent()].sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  }

  clearForTask(taskId: string): number {
    let removed = 0
    for (const [id, g] of [...this.threadGrants]) {
      if (g.taskId === taskId) { this.threadGrants.delete(id); removed += 1 }
    }
    if (removed > 0) this.bus.emit('grants.updated', { items: this.list() })
    return removed
  }

  /** 按动作指纹与最高允许档位匹配已存授权；命中则自增计数并记录 M0 审计事件。 */
  findMatch(input: {
    readonly grantKey?: string
    readonly maxScope: ApprovalGrantScope
    readonly taskId?: string
    readonly workspaceId?: string
  }): ApprovalGrant | undefined {
    if (!input.grantKey || input.maxScope === 'once') return undefined
    const at = this.now().toISOString()

    if (input.taskId) {
      for (const [id, g] of this.threadGrants) {
        if (g.grantKey === input.grantKey && g.taskId === input.taskId) {
          const hit: ApprovalGrant = { ...g, lastUsedAt: at, hitCount: g.hitCount + 1 }
          this.threadGrants.set(id, hit)
          this.recordHit(hit, input.taskId, at)
          return hit
        }
      }
    }

    if (input.maxScope !== 'persistent') return undefined
    const list = this.loadPersistent()
    const idx = list.findIndex(g => g.grantKey === input.grantKey && (!g.workspaceId || g.workspaceId === input.workspaceId))
    if (idx < 0) return undefined
    const hit: ApprovalGrant = { ...list[idx]!, lastUsedAt: at, hitCount: list[idx]!.hitCount + 1 }
    list[idx] = hit
    this.savePersistent(list)
    this.recordHit(hit, input.taskId, at)
    return hit
  }

  /** 按老板拍板创建记忆授权，强制受 maxScope 钳制，绝不允许越级提权。 */
  grant(input: {
    readonly requestedScope: ApprovalGrantScope
    readonly maxScope: ApprovalGrantScope
    readonly grantKey?: string
    readonly label: string
    readonly toolName: string
    readonly taskId?: string
    readonly workspaceId?: string
    readonly rulingId?: string
  }): ApprovalGrant | undefined {
    if (!input.grantKey) return undefined
    const effectiveRank = Math.min(SCOPE_RANK[input.requestedScope], SCOPE_RANK[input.maxScope])
    if (effectiveRank <= SCOPE_RANK.once) return undefined
    const scope: 'thread' | 'persistent' = effectiveRank === SCOPE_RANK.persistent ? 'persistent' : 'thread'
    if (scope === 'thread' && !input.taskId) return undefined

    const at = this.now().toISOString()
    const entry: ApprovalGrant = {
      id: `gr-${randomUUID().slice(0, 10)}`,
      scope,
      grantKey: input.grantKey,
      label: input.label,
      toolName: input.toolName,
      ...(scope === 'thread' && input.taskId ? { taskId: input.taskId } : {}),
      ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
      createdAt: at,
      hitCount: 0,
    }

    if (scope === 'thread') {
      for (const [k, existing] of [...this.threadGrants]) {
        if (existing.grantKey === entry.grantKey && existing.taskId === entry.taskId) this.threadGrants.delete(k)
      }
      this.threadGrants.set(entry.id, entry)
    } else {
      const rest = this.loadPersistent().filter(g => !(g.grantKey === entry.grantKey && g.workspaceId === entry.workspaceId))
      this.savePersistent([...rest, entry])
    }

    this.appender.append({
      id: `grant:created:${entry.id}`, at, stream: input.taskId ? `ticket:${input.taskId}` : 'ruling:global',
      type: 'ruling.grant_created', source: { kind: 'human', ref: 'boss' }, evidence: [], taint: 'trusted',
      payload: { grantId: entry.id, scope, grantKey: entry.grantKey, label: entry.label, toolName: entry.toolName, ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}), ...(input.rulingId ? { rulingId: input.rulingId } : {}) },
    })
    this.bus.emit('grants.updated', { items: this.list() }, at)
    return entry
  }

  revoke(id: string): boolean {
    const at = this.now().toISOString()
    let removed: ApprovalGrant | undefined
    if (this.threadGrants.has(id)) {
      removed = this.threadGrants.get(id)
      this.threadGrants.delete(id)
    } else {
      const list = this.loadPersistent()
      const idx = list.findIndex(g => g.id === id)
      if (idx >= 0) {
        removed = list[idx]
        this.savePersistent(list.filter(g => g.id !== id))
      }
    }
    if (!removed) return false
    this.appender.append({
      id: `grant:revoked:${id}`, at, stream: 'ruling:global',
      type: 'ruling.grant_revoked', source: { kind: 'human', ref: 'boss' }, evidence: [], taint: 'trusted',
      payload: { grantId: id, grantKey: removed.grantKey, scope: removed.scope },
    })
    this.bus.emit('grants.updated', { items: this.list() }, at)
    return true
  }

  revokeAll(): { readonly clearedCount: number; readonly clearedThreadCount: number; readonly clearedPersistentCount: number } {
    const at = this.now().toISOString()
    const clearedThreadCount = this.threadGrants.size
    const clearedPersistentCount = this.loadPersistent().length
    const clearedCount = clearedThreadCount + clearedPersistentCount
    this.threadGrants.clear()
    this.savePersistent([])
    this.appender.append({
      id: `grant:reset:${Date.now()}:${randomUUID().slice(0, 6)}`, at, stream: 'ruling:global',
      type: 'ruling.grants_reset', source: { kind: 'human', ref: 'boss' }, evidence: [], taint: 'trusted',
      payload: { clearedCount, clearedThreadCount, clearedPersistentCount },
    })
    this.bus.emit('grants.updated', { items: [] }, at)
    return { clearedCount, clearedThreadCount, clearedPersistentCount }
  }

  private recordHit(grant: ApprovalGrant, taskId: string | undefined, at: string): void {
    this.appender.append({
      id: `grant:hit:${grant.id}:${grant.hitCount}:${Date.now()}`, at, stream: taskId ? `ticket:${taskId}` : 'ruling:global',
      type: 'ruling.grant_hit', source: { kind: 'system', ref: 'approval-grants' }, evidence: [], taint: 'trusted',
      payload: { grantId: grant.id, scope: grant.scope, grantKey: grant.grantKey, hitCount: grant.hitCount },
    })
    this.bus.emit('grants.updated', { items: this.list() }, at)
  }
}
