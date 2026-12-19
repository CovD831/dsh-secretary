/** 直连工位 Worktree 置备与后台可取消 prepare 协调辅助。 */
import { join } from 'node:path'
import { checkMandateIsolation, provisionWorktree, type WorkspaceDef } from '../../workspaces/index.ts'
import type { SpineAppender } from '../../spine/types.ts'
import { runWorkspacePrepare } from '../long-run-control.ts'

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
