/** DirectThread 交付返工引擎：行内 Diff 批注返工、批注解决切换、检查点安全回滚与工作树变基解冲突闭环。 */
import { randomUUID } from 'node:crypto'
import type { Settings } from '../../policy.ts'
import type { EventType, SpineAppender } from '../../spine/index.ts'
import {
  abortWorktreeRebase, buildBatchDiffCommentReworkPrompt, buildRebaseConflictPrompt,
  createReworkCheckpoint, finalizeWorktreeRebase, normalizeBatchComments, prepareWorktreeRebase,
  rollbackToCheckpoint,
} from '../git-delivery-ops.ts'
import { threadAsTask } from '../swarms/helpers.ts'
import type { DiffLineComment } from '../worker-guard.ts'
import { assertReworkableWorktreeRecord } from '../worktree-rework-helper.ts'
import { clearThreadDiffStatCache } from './diff-stat.ts'
import type { DirectThreadManager } from './manager.ts'
import type { NotificationItem, ThreadRecord } from './types.ts'

export interface ThreadDeliveryDeps {
  readonly threads: DirectThreadManager
  readonly getSettings: () => Settings
  readonly appender?: SpineAppender
  readonly now?: () => Date
}

export interface BatchCommentInputItem {
  readonly path: string
  readonly line: number
  readonly side?: 'old' | 'new'
  readonly comment: string
}

const BUSY_STATUSES = new Set<ThreadRecord['status']>(['running', 'waiting_approval'])
const httpErr = (statusCode: number, msg: string) => Object.assign(new Error(msg), { statusCode })
const isBusy = (cur: ThreadRecord): boolean => BUSY_STATUSES.has(cur.status)

function resolveBaseBranch(cur: ThreadRecord, settings: Settings): string {
  const ws = cur.workspaceId ? settings.workspaces.find(w => w.id === cur.workspaceId) : undefined
  return ws?.baseBranch || cur.baseBranch || 'main'
}

function appendDeliverySpine(deps: ThreadDeliveryDeps, rec: ThreadRecord, type: EventType, payload: Record<string, unknown>): void {
  if (!deps.appender) return
  const at = (deps.now ?? (() => new Date()))().toISOString()
  deps.appender.append({
    id: `th-dlv:${rec.id}:${type}:${randomUUID().slice(0, 8)}`, at, stream: `thread:${rec.id}`,
    type, source: { kind: 'system', ref: 'direct-threads' }, evidence: [], taint: 'trusted',
    payload: { threadId: rec.id, workspaceId: rec.workspaceId, ...payload },
  })
}

function emitNote(threads: DirectThreadManager, rec: ThreadRecord, level: NotificationItem['level'], message: string, now?: () => Date): void {
  threads.appendAndEmit(rec.id, {
    id: `ntf-${randomUUID().slice(0, 10)}`, kind: 'notification',
    createdAt: (now ?? (() => new Date()))().toISOString(), level, message,
  })
}

/** 批量记录 Diff 行内批注、创建返工检查点并驱动 DirectThread 发起返工轮次。 */
export async function batchCommentAndReworkThread(
  deps: ThreadDeliveryDeps,
  threadId: string,
  comments: readonly BatchCommentInputItem[],
): Promise<ThreadRecord> {
  const cur = deps.threads.get(threadId)
  assertReworkableWorktreeRecord(cur ? threadAsTask(cur) : undefined, threadId, Boolean(cur && isBusy(cur)))
  const nowIso = (deps.now ?? (() => new Date()))().toISOString()
  const added: DiffLineComment[] = normalizeBatchComments(comments, nowIso)
  const cp = await createReworkCheckpoint(threadAsTask(cur!), `r${(cur!.reworkCount ?? 0) + 1}`)
  const latest = deps.threads.get(threadId)
  assertReworkableWorktreeRecord(latest ? threadAsTask(latest) : undefined, threadId, Boolean(latest && isBusy(latest)))
  const nextComments = [...(latest!.comments ?? []), ...added]
  const updated = deps.threads.emitUpdated({
    ...latest!,
    comments: nextComments,
    checkpoints: [...(latest!.checkpoints ?? []), cp],
    reworkCount: (latest!.reworkCount ?? 0) + 1,
  })
  appendDeliverySpine(deps, updated, 'thread.comment_rework', { count: added.length, checkpoint: cp.ref, reworkCount: updated.reworkCount })
  const prompt = buildBatchDiffCommentReworkPrompt(nextComments, updated.title)
  await deps.threads.sendMessage(threadId, { text: prompt, delivery: 'auto', origin: 'boss' })
  return deps.threads.get(threadId) ?? updated
}

/** 标记或取消解决 DirectThread 上的单条 Diff 批注。 */
export function resolveThreadComment(
  deps: Pick<ThreadDeliveryDeps, 'threads' | 'now'>,
  threadId: string,
  commentId: string,
  resolved: boolean,
): ThreadRecord {
  const cur = deps.threads.get(threadId)
  if (!cur) throw httpErr(404, `未找到工位线程: ${threadId}`)
  const existing = cur.comments ?? []
  if (!existing.some(c => c.id === commentId)) throw httpErr(404, `未找到批注: ${commentId}`)
  const at = (deps.now ?? (() => new Date()))().toISOString()
  const comments = existing.map(c => (c.id === commentId ? { ...c, resolved, resolvedAt: resolved ? at : undefined } : c))
  return deps.threads.emitUpdated({ ...cur, comments })
}

/** 将 DirectThread worktree 回滚到指定的检查点 ref，并清理未决变基标记。 */
export async function rollbackThreadCheckpoint(
  deps: ThreadDeliveryDeps,
  threadId: string,
  refName: string,
): Promise<{ readonly ok: true; readonly ref: string; readonly head: string; readonly thread: ThreadRecord }> {
  const cur = deps.threads.get(threadId)
  assertReworkableWorktreeRecord(cur ? threadAsTask(cur) : undefined, threadId, Boolean(cur && isBusy(cur)))
  const outcome = await rollbackToCheckpoint(threadAsTask(cur!), refName)
  clearThreadDiffStatCache()
  const latest = deps.threads.get(threadId) ?? cur!
  const thread = deps.threads.emitUpdated({ ...latest, activeRebase: undefined })
  emitNote(deps.threads, thread, 'info', `已回滚工作目录至检查点 ${refName}。`, deps.now)
  appendDeliverySpine(deps, thread, 'thread.rollback_checkpoint', { ref: outcome.ref, head: outcome.head })
  return { ...outcome, thread }
}

/** 创建变基前检查点并向 baseBranch 发起变基；若有冲突则派发 DirectThread AI 自动解冲突轮次。 */
export async function rebaseResolveThreadConflicts(
  deps: ThreadDeliveryDeps,
  threadId: string,
): Promise<{ readonly thread: ThreadRecord; readonly rebasedCleanly: boolean; readonly conflicts: readonly string[] }> {
  const cur = deps.threads.get(threadId)
  assertReworkableWorktreeRecord(cur ? threadAsTask(cur) : undefined, threadId, Boolean(cur && isBusy(cur)))
  const baseBranch = resolveBaseBranch(cur!, deps.getSettings())
  const cp = await createReworkCheckpoint(threadAsTask(cur!), 'rebase')
  const prep = await prepareWorktreeRebase(threadAsTask(cur!), baseBranch)
  const latest = deps.threads.get(threadId)
  assertReworkableWorktreeRecord(latest ? threadAsTask(latest) : undefined, threadId, Boolean(latest && isBusy(latest)))
  if (prep.rebasedCleanly) {
    clearThreadDiffStatCache()
    const cleanRec = deps.threads.emitUpdated({
      ...latest!, checkpoints: [...(latest!.checkpoints ?? []), cp], activeRebase: undefined,
    })
    emitNote(deps.threads, cleanRec, 'info', `已干净变基至 ${baseBranch}，无冲突。`, deps.now)
    appendDeliverySpine(deps, cleanRec, 'thread.rebase_resolved', { baseBranch, clean: true, checkpoint: cp.ref })
    return { thread: cleanRec, rebasedCleanly: true, conflicts: [] }
  }
  const staged = deps.threads.emitUpdated({
    ...latest!,
    checkpoints: [...(latest!.checkpoints ?? []), cp],
    reworkCount: (latest!.reworkCount ?? 0) + 1,
    activeRebase: { baseBranch },
  })
  appendDeliverySpine(deps, staged, 'thread.rebase_started', { baseBranch, conflicts: prep.conflicts, checkpoint: cp.ref })
  const prompt = buildRebaseConflictPrompt(threadAsTask(staged), baseBranch, prep.conflicts)
  await deps.threads.sendMessage(threadId, { text: prompt, delivery: 'auto', origin: 'boss' })
  return { thread: deps.threads.get(threadId) ?? staged, rebasedCleanly: false, conflicts: prep.conflicts }
}

/** 回合结束时自动收尾 DirectThread 变基状态：成功则 git rebase --continue，中止/失败则安全 git rebase --abort。 */
export async function finalizeThreadRebaseAfterTurn(
  deps: ThreadDeliveryDeps,
  rec: ThreadRecord,
  outcome: { readonly error?: string; readonly aborted?: boolean },
): Promise<ThreadRecord | undefined> {
  const cur = deps.threads.get(rec.id)
  if (!cur?.activeRebase) return undefined
  const { baseBranch } = cur.activeRebase
  if (outcome.aborted || outcome.error) {
    await abortWorktreeRebase(cur.workDir)
    clearThreadDiffStatCache()
    const latest = deps.threads.get(cur.id) ?? cur
    const next = deps.threads.emitUpdated({ ...latest, activeRebase: undefined })
    emitNote(deps.threads, next, outcome.aborted ? 'warning' : 'error', outcome.aborted ? '变基已中止，已安全撤回并保留原检查点。' : `变基解冲突回合失败（${outcome.error}），已安全中止变基。`, deps.now)
    appendDeliverySpine(deps, next, 'thread.rebase_aborted', { baseBranch, aborted: Boolean(outcome.aborted), error: outcome.error })
    return next
  }
  const fin = await finalizeWorktreeRebase(cur.workDir, baseBranch)
  clearThreadDiffStatCache()
  const latest = deps.threads.get(cur.id) ?? cur
  if (!fin.ok) {
    const failed = deps.threads.emitUpdated({ ...latest, status: 'error', lastError: fin.error, activeRebase: undefined })
    emitNote(deps.threads, failed, 'error', fin.error, deps.now)
    appendDeliverySpine(deps, failed, 'thread.rebase_failed', { baseBranch, error: fin.error })
    return failed
  }
  const finalized = deps.threads.emitUpdated({ ...latest, activeRebase: undefined })
  if (fin.rebased) emitNote(deps.threads, finalized, 'info', `变基已完成，分支已更新至 ${baseBranch}。`, deps.now)
  appendDeliverySpine(deps, finalized, 'thread.rebase_completed', { baseBranch, rebased: fin.rebased })
  return finalized
}
