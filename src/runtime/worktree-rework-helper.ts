/** 跟进编码任务的同 Worktree 复用解析、跟进返工负载构造与可返工状态校验。 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { WorkspaceDef } from '../workspaces/types.ts'
import { canonicalPath } from './process-control.ts'
import type { ReworkCheckpoint, TaskRecord } from './worker-guard.ts'
import type { StartTaskInput } from './worker-runner-helpers.ts'
import type { WorkItemManager, WorkItemRecord } from './work-items.ts'

export const ACTIVE_TASK_STATUSES = new Set<TaskRecord['status']>(['queued', 'running', 'waiting_approval', 'waiting_quota'])

const httpErr = (statusCode: number, msg: string) => Object.assign(new Error(msg), { statusCode })
const escapeRegex = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const sameDir = (a: string, b: string): boolean => canonicalPath(a) === canonicalPath(b)

function mentionsDifferentWorkspace(workspaces: readonly WorkspaceDef[], candWsId: string, title?: string, prompt?: string): boolean {
  const text = `${title ?? ''}\n${prompt ?? ''}`
  return workspaces.some(w =>
    w.id !== candWsId && new RegExp(`(?<![A-Za-z0-9_-])${escapeRegex(w.id)}(?![A-Za-z0-9_-])`, 'i').test(text),
  )
}

export function assertReworkableWorktreeRecord(cur: TaskRecord | undefined, taskId: string, isBusy: boolean): TaskRecord {
  if (!cur) throw httpErr(404, `未找到任务: ${taskId}`)
  if (cur.editMode !== 'worktree' || !cur.branch || cur.worktreeMergedAt || cur.worktreeCleanedAt) {
    throw httpErr(400, '仅未合并且未清理的 worktree 任务支持该操作')
  }
  if (!existsSync(cur.workDir)) throw httpErr(400, '任务 worktree 目录不存在')
  if (isBusy) throw httpErr(409, '任务仍在运行或处理中，请等待完成后再操作')
  return cur
}

export function resolveWorkItemForRef(
  workItems: Pick<WorkItemManager, 'get' | 'findByTask'> | undefined,
  getTask: (id: string) => TaskRecord | undefined,
  ref?: string,
): WorkItemRecord | undefined {
  const trimmed = ref?.trim()
  if (!workItems || !trimmed) return undefined
  const direct = getTask(trimmed)
  if (direct) return (direct.workItemId ? workItems.get(direct.workItemId) : undefined) ?? workItems.findByTask(direct.id)
  return workItems.get(trimmed)
}

export interface ReusableWorktreeResolution {
  readonly task?: TaskRecord
  readonly normalizedWorkItemId?: string
}

export function resolveReusableWorktreeCandidate(opts: {
  readonly input: StartTaskInput
  readonly ws: WorkspaceDef | undefined
  readonly workspaces: readonly WorkspaceDef[]
  readonly resolvedEditMode: TaskRecord['editMode']
  readonly getTask: (id: string) => TaskRecord | undefined
  readonly isTaskBusy: (id: string) => boolean
  readonly workItems?: Pick<WorkItemManager, 'get' | 'findByTask'>
}): ReusableWorktreeResolution {
  const ref = opts.input.workItemId?.trim()
  if (!ref) return {}
  const direct = opts.getTask(ref)
  const wi = direct
    ? ((direct.workItemId ? opts.workItems?.get(direct.workItemId) : undefined) ?? opts.workItems?.findByTask(direct.id))
    : opts.workItems?.get(ref)
  const normalizedWorkItemId = wi?.id
  const withWi = (task?: TaskRecord): ReusableWorktreeResolution => ({
    ...(task ? { task } : {}),
    ...(normalizedWorkItemId ? { normalizedWorkItemId } : {}),
  })
  const cand = direct
    ? (direct.editMode === 'worktree' ? direct : (wi?.primaryWorktreeTaskId ? opts.getTask(wi.primaryWorktreeTaskId) : undefined))
    : (wi?.primaryWorktreeTaskId
        ? opts.getTask(wi.primaryWorktreeTaskId)
        : [...(wi?.taskIds ?? [])].reverse().map(opts.getTask).find(t => t?.editMode === 'worktree'))

  if (opts.input.mode !== 'coding' || opts.resolvedEditMode !== 'worktree' || opts.input.retryOf) return withWi()
  if (!cand || cand.mode !== 'coding' || cand.editMode !== 'worktree' || !cand.branch || cand.worktreeMergedAt || cand.worktreeCleanedAt) return withWi()
  if (!existsSync(cand.workDir) || !existsSync(join(cand.workDir, '.git'))) return withWi()
  if (opts.isTaskBusy(cand.id) || ACTIVE_TASK_STATUSES.has(cand.status)) return withWi()
  const candWs = opts.workspaces.find(w => w.id === cand.workspaceId)
  if (!candWs) return withWi()

  const hasWsId = Boolean(opts.input.workspaceId?.trim())
  const hasCwd = Boolean(opts.input.cwd?.trim())
  if (hasWsId && opts.ws?.id !== cand.workspaceId) return withWi()
  if (hasCwd && !sameDir(opts.input.cwd!.trim(), candWs.repository) && !sameDir(opts.input.cwd!.trim(), cand.workDir)) return withWi()
  if (!hasWsId && !hasCwd && mentionsDifferentWorkspace(opts.workspaces, cand.workspaceId!, opts.input.title, opts.input.prompt)) return withWi()
  if (opts.input.harness && cand.harness && opts.input.harness !== cand.harness) return withWi()
  return withWi(cand)
}

export interface FollowupReworkLaunch {
  readonly updated: TaskRecord
  readonly extra: {
    readonly verifyCommands?: readonly string[]
    readonly maxTokens?: number
    readonly maxTurns?: number
    readonly idleTimeoutMs?: number
    readonly parentSessionFile?: string
    readonly declaredPaths?: readonly string[]
    readonly resumePrompt: string
    readonly resumeExternalSessionId?: string
    readonly isRework: true
  }
}

export function buildFollowupReworkLaunch(
  cur: TaskRecord,
  input: StartTaskInput,
  cp: ReworkCheckpoint,
  workItemId?: string,
): FollowupReworkLaunch {
  const { endedAt: _e, error: _err, quotaRetryCount: _q, nextRetryAt: _n, ...rest } = cur
  const mergedDeclaredPaths = [...new Set([...(cur.declaredPaths ?? []), ...(input.declaredPaths ?? [])])]
  const resolvedWorkItemId = (workItemId?.trim() || undefined) ?? cur.workItemId
  const trimmedTitle = input.title.trim(), trimmedPrompt = input.prompt.trim()
  const nextPrompt = !trimmedPrompt ? cur.prompt : (cur.prompt.includes(trimmedPrompt) ? cur.prompt : `${cur.prompt.slice(0, 800)}\n\n[跟进需求] ${trimmedPrompt}`)
  const resumePrompt = [
    `老板在同一工作事项（worktree 分支 ${cur.branch ?? '当前分支'}）下达了跟进修改要求，请直接在当前工作目录原分支已有改动基础上继续修改并完成验证（严禁覆盖或丢弃既有有效改动）：`,
    trimmedTitle && trimmedTitle !== cur.title.trim() ? `- 跟进任务：${trimmedTitle}` : '',
    trimmedPrompt,
  ].filter(Boolean).join('\n')

  const updated: TaskRecord = {
    ...rest,
    title: trimmedTitle || cur.title,
    prompt: nextPrompt,
    ...(resolvedWorkItemId ? { workItemId: resolvedWorkItemId } : {}),
    ...(mergedDeclaredPaths.length ? { declaredPaths: mergedDeclaredPaths } : {}),
    ...(input.harness && !cur.harness ? { harness: input.harness } : {}),
    ...(input.provider ? { provider: input.provider } : {}),
    ...(input.model ? { model: input.model } : {}),
    ...(input.effort ? { effort: input.effort } : {}),
    ...(input.profileId ? { profileId: input.profileId } : {}),
    ...(input.capabilities?.length ? { capabilities: [...new Set([...(cur.capabilities ?? []), ...input.capabilities])] } : {}),
    ...(input.strictIsolation !== undefined ? { strictIsolation: input.strictIsolation } : {}),
    ...(input.spendGateApproved ? { spendGateApproved: true } : {}),
    ...(input.workflowRunId ? { workflowRunId: input.workflowRunId } : {}),
    ...(input.workflowStepId ? { workflowStepId: input.workflowStepId } : {}),
    acceptanceFailureFingerprints: [],
    checkpoints: [...(cur.checkpoints ?? []), cp],
    reworkCount: (cur.reworkCount ?? 0) + 1,
    status: 'running',
    phase: 'running',
  }
  const extra = {
    resumePrompt,
    isRework: true as const,
    ...(cur.externalSessionId ? { resumeExternalSessionId: cur.externalSessionId } : {}),
    ...(mergedDeclaredPaths.length ? { declaredPaths: mergedDeclaredPaths } : {}),
    ...(input.verifyCommands?.length ? { verifyCommands: input.verifyCommands } : {}),
    ...(input.maxTokens !== undefined ? { maxTokens: input.maxTokens } : {}),
    ...(input.maxTurns !== undefined ? { maxTurns: input.maxTurns } : {}),
    ...(input.idleTimeoutMs !== undefined ? { idleTimeoutMs: input.idleTimeoutMs } : {}),
    ...(input.parentSessionFile ? { parentSessionFile: input.parentSessionFile } : {}),
  }
  return { updated, extra }
}
