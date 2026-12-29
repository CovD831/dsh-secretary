/** DirectThread 与 TaskRunner 共享的工作区并发信号量槽位适配器。 */
import type { Settings } from '../../policy.ts'
import { buildTaskSlotRequirements } from '../subagent-delegation.ts'
import type { WorkspaceSlotCoordinator } from '../workspace-semaphore.ts'
import type { ThreadRecord } from './types.ts'

export const threadSlotId = (threadId: string): string => `thread:${threadId}`

export function cancelThreadWorkspaceSlot(slots: WorkspaceSlotCoordinator | undefined, threadId: string): boolean {
  return slots ? slots.cancelQueued(threadSlotId(threadId)) : false
}

export function releaseThreadWorkspaceSlot(slots: WorkspaceSlotCoordinator | undefined, threadId: string): void {
  if (!slots) return
  const key = threadSlotId(threadId)
  slots.cancelQueued(key)
  slots.releaseAll(key)
}

export interface ThreadSlotAcquisition {
  readonly acquired: boolean
  readonly release: () => void
  readonly waitPromise?: Promise<boolean>
}

export function tryAcquireOrQueueThreadSlot(inp: {
  readonly slots: WorkspaceSlotCoordinator | undefined
  readonly rec: ThreadRecord
  readonly getSettings: () => Settings
  readonly isCancelled: () => boolean
}): ThreadSlotAcquisition {
  const { slots, rec } = inp
  if (!slots || rec.spaceKind === 'general') return { acquired: true, release: () => {} }
  const slotId = threadSlotId(rec.id)
  const settings = inp.getSettings()
  const ws = rec.workspaceId ? settings.workspaces.find(w => w.id === rec.workspaceId) : undefined
  const reqs = buildTaskSlotRequirements(
    { mode: 'coding', editMode: rec.editMode, workDir: rec.workDir, workspaceId: rec.workspaceId },
    ws,
    inp.getSettings,
  )
  let released = false
  const release = () => {
    if (released) return
    released = true
    slots.cancelQueued(slotId)
    slots.releaseAll(slotId)
  }
  let settled = false
  let done!: (ok: boolean) => void
  const waitPromise = new Promise<boolean>(resolve => {
    done = ok => { if (!settled) { settled = true; resolve(ok) } }
  })
  const okNow = slots.tryAcquireOrEnqueue(slotId, reqs, {
    priority: 2,
    depth: 1,
    start: () => {
      if (inp.isCancelled()) { release(); done(false); return }
      done(true)
    },
    cancel: () => { release(); done(false) },
  })
  if (okNow) {
    if (inp.isCancelled()) { release(); return { acquired: false, release } }
    return { acquired: true, release }
  }
  return { acquired: false, release, waitPromise }
}
