/** 直连工位空间解析、Worktree 置备、记录构造与后台可取消 prepare 协调辅助。 */
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { CapabilityId, Settings } from '../../policy.ts'
import { ensureSpaceArtifactsDir, GENERAL_SPACE_ID, isGeneralSpaceRequested, provisionGeneralSpace } from '../../workspaces/general-space.ts'
import { checkMandateIsolation, provisionWorktree, resolveWorkspaceForText, type WorkspaceDef } from '../../workspaces/index.ts'
import type { SpineAppender } from '../../spine/types.ts'
import type { WorkerHarnessId } from '../cli-adapters/types.ts'
import { assertEgoCapabilitySupportedOnHarness } from '../capabilities.ts'
import { runWorkspacePrepare } from '../long-run-control.ts'
import { resolveAgentProfile } from '../profiles.ts'
import type { ProviderManager } from '../providers.ts'
import type { ImportableSessionEntry } from '../session-discovery.ts'
import type { CreateThreadInput, ThreadEditMode, ThreadRecord } from './types.ts'

const httpErr = (statusCode: number, msg: string) => Object.assign(new Error(msg), { statusCode })

export async function resolveAndProvisionThread(opts: {
  readonly input: CreateThreadInput
  readonly settings: Settings
  readonly stateDir: string
  readonly providers: ProviderManager
  readonly appender: SpineAppender
  readonly nowIso: string
  readonly onDeferPrepare: (id: string, args: { readonly workDir: string; readonly prepare: string; readonly stateDir: string }) => void
}): Promise<ThreadRecord> {
  const { input, settings, stateDir, providers, appender, nowIso } = opts
  const explicitGeneral = input.spaceKind === 'general' || input.workspaceId?.trim() === GENERAL_SPACE_ID
  const wantGeneral = explicitGeneral || isGeneralSpaceRequested({ workspaceId: input.workspaceId, cwd: input.cwd, workspacesCount: settings.workspaces.length })
  if (input.workspaceId && !explicitGeneral && !settings.workspaces.find(w => w.id === input.workspaceId)) {
    throw httpErr(400, `找不到工作区: ${input.workspaceId}`)
  }
  const ws = wantGeneral ? undefined : resolveWorkspaceForText(settings.workspaces, { explicitId: input.workspaceId, cwd: input.cwd, title: input.title, prompt: input.promptHint })
  const isNamedSpace = ws?.kind === 'space'
  const isGeneral = wantGeneral || isNamedSpace
  const baseDir = wantGeneral ? undefined : (input.cwd ?? ws?.repository)
  if (!wantGeneral && !baseDir) throw httpErr(400, '未指定工作目录且尚未配置工作区')

  const id = `th-${randomUUID().slice(0, 10)}`
  const editMode: ThreadEditMode = isGeneral ? 'in-place' : (input.editMode ?? ws?.editMode ?? 'in-place')
  const profile = input.profileId ? resolveAgentProfile(input.profileId, settings, { mode: 'coding', providers }) : undefined
  const harness: WorkerHarnessId = input.harness ?? profile?.harness ?? settings.harnesses?.defaults?.coding ?? 'pi'
  const provider = input.provider ?? profile?.provider, model = input.model ?? profile?.model, effort = input.effort ?? profile?.effort
  const capabilities = input.capabilities ?? (profile?.capabilities.length ? profile.capabilities : undefined)
  const egoChk = assertEgoCapabilitySupportedOnHarness(harness, capabilities)
  if (!egoChk.ok) throw httpErr(400, egoChk.reason)
  const strictIsolation = input.strictIsolation ?? profile?.strictIsolation
  let workDir = wantGeneral ? provisionGeneralSpace(stateDir, id).workDir : (isNamedSpace ? ensureSpaceArtifactsDir(baseDir!) : baseDir!)
  let branch: string | undefined

  if (!isGeneral && editMode === 'worktree') {
    const deferPrepare = Boolean(input.deferPrepare && ws?.prepare?.trim())
    const prov = await provisionThreadWorktree({ id, stateDir, ws, appender, ...(deferPrepare ? { skipPrepare: true } : {}) })
    workDir = prov.workDir; branch = prov.branch
    if (deferPrepare && ws?.prepare?.trim()) opts.onDeferPrepare(id, { workDir, prepare: ws.prepare, stateDir })
  }

  return {
    id, title: input.title?.trim() || (wantGeneral ? '通用空间 · 新对话' : (ws ? `${ws.id} · 新对话` : `新对话 · ${profile?.label ?? harness}`)),
    ...(isGeneral ? { spaceKind: 'general' as const } : {}),
    ...(ws ? { workspaceId: ws.id, ...(isNamedSpace ? {} : { baseBranch: ws.baseBranch }) } : {}),
    harness, ...(input.profileId ? { profileId: input.profileId } : {}), ...(provider ? { provider } : {}),
    ...(model ? { model } : {}), ...(effort ? { effort } : {}),
    ...(capabilities?.length ? { capabilities: [...capabilities] } : {}),
    ...(strictIsolation !== undefined ? { strictIsolation } : {}),
    ...(input.headless ? { headless: true } : {}),
    editMode, workDir, ...(branch ? { branch } : {}), status: 'idle', canSteer: harness === 'pi' || harness === 'codex',
    ...(input.race ? { race: input.race } : {}), ...(input.swarm ? { swarm: input.swarm } : {}), createdAt: nowIso, updatedAt: nowIso,
  }
}

export interface ThreadUpdatePatch {
  readonly title?: string; readonly archived?: boolean; readonly profileId?: string; readonly provider?: string
  readonly model?: string; readonly effort?: string; readonly harness?: WorkerHarnessId
  readonly capabilities?: readonly CapabilityId[]; readonly strictIsolation?: boolean
}

export function applyThreadUpdatePatch(cur: ThreadRecord, patch: ThreadUpdatePatch, nowIso: string): { readonly next: ThreadRecord; readonly shouldReleaseDriver: boolean } {
  const cross = patch.harness !== undefined && patch.harness !== cur.harness
  const next: ThreadRecord = {
    ...cur,
    ...(cross ? { provider: undefined, model: undefined, profileId: undefined } : {}),
    ...(patch.title !== undefined && patch.title.trim() ? { title: patch.title.trim().slice(0, 120) } : {}),
    ...(patch.archived !== undefined ? { archivedAt: patch.archived ? nowIso : undefined } : {}),
    ...(patch.profileId !== undefined ? { profileId: patch.profileId || undefined } : {}),
    ...(patch.provider !== undefined ? { provider: patch.provider || undefined } : {}),
    ...(patch.model !== undefined ? { model: patch.model || undefined } : {}),
    ...(patch.effort !== undefined ? { effort: patch.effort || undefined } : {}),
    ...(patch.capabilities !== undefined ? { capabilities: patch.capabilities.length ? [...patch.capabilities] : undefined } : {}),
    ...(patch.strictIsolation !== undefined ? { strictIsolation: patch.strictIsolation } : {}),
    ...(patch.harness !== undefined ? { harness: patch.harness, canSteer: patch.harness === 'pi' || patch.harness === 'codex' } : {}),
  }
  const egoChk = assertEgoCapabilitySupportedOnHarness(next.harness, next.capabilities)
  if (!egoChk.ok) throw httpErr(400, egoChk.reason)
  const shouldReleaseDriver = Boolean((patch.harness && patch.harness !== cur.harness) || (patch.provider !== undefined && patch.provider !== cur.provider) || (patch.model !== undefined && patch.model !== cur.model) || (patch.strictIsolation !== undefined && patch.strictIsolation !== cur.strictIsolation))
  return { next, shouldReleaseDriver }
}

export function buildImportedThreadRecord(opts: {
  readonly provider: 'claude' | 'codex'
  readonly entry: ImportableSessionEntry
  readonly ws?: WorkspaceDef
  readonly nowIso: string
}): ThreadRecord {
  const { provider, entry, ws, nowIso } = opts
  const workDir = (entry.cwd && existsSync(entry.cwd)) ? entry.cwd : ws?.repository
  if (!workDir) throw httpErr(400, '该历史会话原目录不存在且未匹配到已配置工作区')
  const id = `th-${randomUUID().slice(0, 10)}`
  return {
    id, title: entry.title, ...(ws ? { workspaceId: ws.id, baseBranch: ws.baseBranch } : {}),
    harness: provider, ...(entry.model ? { model: entry.model } : {}),
    editMode: 'in-place', workDir, status: 'idle', canSteer: provider === 'codex', externalSessionId: entry.sessionId,
    importedFrom: { provider, sessionId: entry.sessionId, importedAt: nowIso },
    createdAt: nowIso, updatedAt: nowIso,
  }
}

export async function provisionThreadWorktree(opts: {
  readonly id: string
  readonly stateDir: string
  readonly ws?: WorkspaceDef
  readonly appender: SpineAppender
  readonly skipPrepare?: boolean
}): Promise<{ readonly workDir: string; readonly branch: string }> {
  const { id, stateDir, ws, appender, skipPrepare } = opts
  if (!ws) throw Object.assign(new Error('worktree 模式需要已注册的 Git 工作区'), { statusCode: 400 })
  const iso = checkMandateIsolation('local-write', ws)
  if (iso.kind === 'deny') throw Object.assign(new Error(iso.blockers.join('; ')), { statusCode: 403 })
  const workDir = join(stateDir, 'worktrees', id)
  const prov = await provisionWorktree({ ticketId: id, workspace: ws, executionName: id, targetDir: workDir, appender })
  if (!skipPrepare && ws.prepare?.trim()) {
    await runWorkspacePrepare({ workDir, prepare: ws.prepare, stateDir }).catch(() => undefined)
  }
  return { workDir, branch: prov.branch }
}

export interface PendingThreadPrepare {
  readonly promise: Promise<{ readonly ok: boolean; readonly error?: string }>
  readonly controller: AbortController
}

/** 跟踪按需延迟执行的工位 prepare 脚本，支持等待与中断取消。 */
export class ThreadPrepareCoordinator {
  private readonly active = new Map<string, PendingThreadPrepare>()

  has(threadId: string): boolean {
    return this.active.has(threadId)
  }

  start(threadId: string, opts: { readonly workDir: string; readonly prepare: string; readonly stateDir: string }): void {
    this.abort(threadId)
    const controller = new AbortController()
    const promise = runWorkspacePrepare({
      workDir: opts.workDir,
      prepare: opts.prepare,
      stateDir: opts.stateDir,
      signal: controller.signal,
    }).then(
      res => (res.ok ? { ok: true as const } : { ok: false as const, error: res.error ?? 'workspace.prepare 执行失败' }),
      err => ({ ok: false as const, error: err instanceof Error ? err.message : String(err) }),
    ).finally(() => {
      const cur = this.active.get(threadId)
      if (cur?.controller === controller) this.active.delete(threadId)
    })
    this.active.set(threadId, { promise, controller })
  }

  async waitIfPending(threadId: string): Promise<{ readonly ok: boolean; readonly error?: string } | undefined> {
    const entry = this.active.get(threadId)
    if (!entry) return undefined
    return entry.promise
  }

  abort(threadId: string): boolean {
    const entry = this.active.get(threadId)
    if (!entry) return false
    entry.controller.abort()
    return true
  }

  abortAll(): void {
    for (const entry of this.active.values()) entry.controller.abort()
    this.active.clear()
  }
}
