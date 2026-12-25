/** 逃逸进程组（setsid）与双 fork 孤儿（ppid=1）按租约环境变量精确收割原语。 */
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'

export const PROC_LEASE_ENV_KEY = 'DSH_PROC_LEASE'
const IS_POSIX = process.platform !== 'win32'
const PS_TIMEOUT_MS = 1_500
const PS_MAX_BUFFER = 16 * 1024 * 1024
const PS_LINE_RE = /^\s*(\d+)\s+(\d+)\s+(\d+)(?:\s+(.*))?$/

export interface ProcessTableEntry {
  readonly pid: number
  readonly ppid: number
  readonly pgid: number
  readonly command: string
}

export type ProcessSnapshotInput = string | readonly ProcessTableEntry[]
export type ProcessSnapshotProvider = () => Promise<ProcessSnapshotInput> | ProcessSnapshotInput

export interface CollectEscapedTargetsOptions {
  readonly rootPid?: number
  readonly leaseId?: string
  readonly entries: readonly ProcessTableEntry[]
  readonly selfPid?: number
  readonly selfPpid?: number
}

export interface EscapedProcessTargets {
  readonly pids: readonly number[]
  readonly pgids: readonly number[]
  readonly protectedPids: ReadonlySet<number>
  readonly protectedPgids: ReadonlySet<number>
}

export interface ReapProcessTreeOptions {
  readonly leaseId?: string
  readonly graceMs?: number
  readonly selfPid?: number
  readonly selfPpid?: number
  readonly snapshot?: ProcessSnapshotInput | ProcessSnapshotProvider
  readonly killFn?: (pid: number, signal: NodeJS.Signals | 0) => void
}

export interface ReapProcessTreeResult {
  readonly initialPids: readonly number[]
  readonly initialPgids: readonly number[]
  readonly finalPids: readonly number[]
  readonly finalPgids: readonly number[]
  readonly signaledTerm: boolean
  readonly signaledKill: boolean
}

export function createProcLeaseId(): string {
  return randomUUID()
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function hasProcLease(command: string, leaseId: string | undefined): boolean {
  if (!leaseId || !command) return false
  const re = new RegExp(`(?:^|\\s)${PROC_LEASE_ENV_KEY}=${escapeRegExp(leaseId)}(?=$|\\s)`)
  return re.test(command)
}

export function parsePsSnapshot(raw: string): ProcessTableEntry[] {
  if (!raw) return []
  const out: ProcessTableEntry[] = []
  for (const line of raw.split(/\r?\n/)) {
    const m = PS_LINE_RE.exec(line)
    if (!m) continue
    const pid = Number(m[1])
    const ppid = Number(m[2])
    const pgid = Number(m[3])
    if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(ppid) || ppid < 0 || !Number.isSafeInteger(pgid) || pgid < 0) {
      continue
    }
    out.push({ pid, ppid, pgid, command: m[4] ?? '' })
  }
  return out
}

async function readProcessTableStatus(
  snapshot?: ProcessSnapshotInput | ProcessSnapshotProvider,
): Promise<{ readonly ok: boolean; readonly entries: readonly ProcessTableEntry[] }> {
  if (snapshot !== undefined) {
    try {
      const val = typeof snapshot === 'function' ? await snapshot() : snapshot
      return { ok: true, entries: typeof val === 'string' ? parsePsSnapshot(val) : [...val] }
    } catch {
      return { ok: false, entries: [] }
    }
  }
  if (!IS_POSIX) return { ok: false, entries: [] }
  return new Promise(resolve => {
    execFile(
      'ps',
      ['eww', '-x', '-o', 'pid=,ppid=,pgid=,command='],
      { encoding: 'utf8', timeout: PS_TIMEOUT_MS, maxBuffer: PS_MAX_BUFFER, windowsHide: true },
      (err, stdout) => {
        if (err || typeof stdout !== 'string') {
          resolve({ ok: false, entries: [] })
          return
        }
        resolve({ ok: true, entries: parsePsSnapshot(stdout) })
      },
    )
  })
}

export async function readProcessTable(
  snapshot?: ProcessSnapshotInput | ProcessSnapshotProvider,
): Promise<readonly ProcessTableEntry[]> {
  return (await readProcessTableStatus(snapshot)).entries
}

function buildProtectedSets(
  byPid: ReadonlyMap<number, ProcessTableEntry>,
  selfPid: number,
  selfPpid?: number,
): { readonly protectedPids: Set<number>; readonly protectedPgids: Set<number> } {
  const protectedPids = new Set<number>([0, 1])
  const protectedPgids = new Set<number>([0, 1])
  const walkUp = (startPid: number | undefined) => {
    const visited = new Set<number>()
    let cur = startPid
    while (cur !== undefined && Number.isInteger(cur) && cur > 1 && !visited.has(cur)) {
      visited.add(cur)
      protectedPids.add(cur)
      const ent = byPid.get(cur)
      if (!ent) break
      if (ent.pgid > 1) protectedPgids.add(ent.pgid)
      cur = ent.ppid
    }
  }
  walkUp(selfPid)
  if (!byPid.has(selfPid) && selfPpid !== undefined && selfPpid > 1) walkUp(selfPpid)
  return { protectedPids, protectedPgids }
}

/** 从进程表快照采集需收割的逃逸子孙 PID/PGID，并严格剔除自身及祖先链。 */
export function collectEscapedProcessTargets(opts: CollectEscapedTargetsOptions): EscapedProcessTargets {
  const selfPid = opts.selfPid ?? process.pid
  const selfPpid = opts.selfPid === undefined ? (opts.selfPpid ?? process.ppid) : opts.selfPpid
  const byPid = new Map<number, ProcessTableEntry>()
  const byPgid = new Map<number, ProcessTableEntry[]>()
  const childrenByPpid = new Map<number, ProcessTableEntry[]>()
  for (const ent of opts.entries) {
    byPid.set(ent.pid, ent)
    const pgList = byPgid.get(ent.pgid) ?? []
    pgList.push(ent)
    byPgid.set(ent.pgid, pgList)
    const chList = childrenByPpid.get(ent.ppid) ?? []
    chList.push(ent)
    childrenByPpid.set(ent.ppid, chList)
  }

  const { protectedPids, protectedPgids } = buildProtectedSets(byPid, selfPid, selfPpid)
  const matchedPids = new Set<number>()
  const matchedPgids = new Set<number>()
  const queue: number[] = []

  const enqueue = (pid: number) => {
    if (!Number.isInteger(pid) || pid <= 1 || protectedPids.has(pid) || matchedPids.has(pid)) return
    matchedPids.add(pid)
    queue.push(pid)
    const ent = byPid.get(pid)
    if (ent && ent.pgid > 1 && !protectedPgids.has(ent.pgid) && !matchedPgids.has(ent.pgid)) {
      matchedPgids.add(ent.pgid)
      for (const peer of byPgid.get(ent.pgid) ?? []) enqueue(peer.pid)
    }
  }

  const validRoot = opts.rootPid !== undefined && Number.isInteger(opts.rootPid) && opts.rootPid > 1 ? opts.rootPid : undefined
  if (validRoot !== undefined && !protectedPids.has(validRoot)) {
    if (byPid.has(validRoot)) enqueue(validRoot)
    else for (const ch of childrenByPpid.get(validRoot) ?? []) enqueue(ch.pid)
    if (!protectedPgids.has(validRoot)) {
      const rootGroup = byPgid.get(validRoot) ?? []
      if (rootGroup.length > 0) matchedPgids.add(validRoot)
      for (const ent of rootGroup) enqueue(ent.pid)
    }
  }
  if (opts.leaseId) {
    for (const ent of opts.entries) {
      if (hasProcLease(ent.command, opts.leaseId)) enqueue(ent.pid)
    }
  }

  while (queue.length > 0) {
    const cur = queue.shift()!
    for (const ch of childrenByPpid.get(cur) ?? []) enqueue(ch.pid)
  }

  return {
    pids: [...matchedPids].sort((a, b) => a - b),
    pgids: [...matchedPgids].sort((a, b) => a - b),
    protectedPids,
    protectedPgids,
  }
}

function waitUnref(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise(resolve => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

function sendSignals(
  sig: NodeJS.Signals,
  rootPid: number | undefined,
  targets: { readonly pids: Iterable<number>; readonly pgids: Iterable<number>; readonly protectedPids: ReadonlySet<number>; readonly protectedPgids: ReadonlySet<number> },
  killFn: (pid: number, signal: NodeJS.Signals | 0) => void,
  signalRoot: boolean,
): boolean {
  const seen = new Set<number>()
  let anySent = false
  const trySend = (target: number): boolean => {
    if (seen.has(target)) return false
    seen.add(target)
    try {
      killFn(target, sig)
      return true
    } catch (err) {
      return (err as NodeJS.ErrnoException)?.code === 'EPERM'
    }
  }

  if (signalRoot && rootPid !== undefined && !targets.protectedPids.has(rootPid)) {
    if (IS_POSIX && !targets.protectedPgids.has(rootPid)) {
      if (trySend(-rootPid) || trySend(rootPid)) anySent = true
    } else if (trySend(rootPid)) {
      anySent = true
    }
  }
  for (const pgid of targets.pgids) {
    if (IS_POSIX && !targets.protectedPgids.has(pgid) && trySend(-pgid)) anySent = true
  }
  for (const pid of targets.pids) {
    if (!targets.protectedPids.has(pid) && trySend(pid)) anySent = true
  }
  return anySent
}

/** 先采集目标快照并对 -rootPid 与逃逸目标发送 SIGTERM，宽限期后对存活或新派生目标补发 SIGKILL。 */
export async function reapProcessTree(
  rootPid: number | undefined,
  opts: ReapProcessTreeOptions = {},
): Promise<ReapProcessTreeResult> {
  const validRoot = rootPid !== undefined && Number.isInteger(rootPid) && rootPid > 1 ? rootPid : undefined
  const graceMs = Math.max(0, Number.isFinite(opts.graceMs) ? (opts.graceMs as number) : 1500)
  const killFn = opts.killFn ?? ((target, sig) => process.kill(target, sig))

  const snap1 = await readProcessTableStatus(opts.snapshot)
  const targets1 = collectEscapedProcessTargets({
    rootPid: validRoot,
    leaseId: opts.leaseId,
    entries: snap1.entries,
    selfPid: opts.selfPid,
    selfPpid: opts.selfPpid,
  })
  const signaledTerm = sendSignals('SIGTERM', validRoot, targets1, killFn, true)
  if (!signaledTerm) {
    return { initialPids: targets1.pids, initialPgids: targets1.pgids, finalPids: [], finalPgids: [], signaledTerm: false, signaledKill: false }
  }

  await waitUnref(graceMs)

  const snap2 = await readProcessTableStatus(opts.snapshot)
  const targets2 = collectEscapedProcessTargets({
    rootPid: validRoot,
    leaseId: opts.leaseId,
    entries: snap2.entries,
    selfPid: opts.selfPid,
    selfPpid: opts.selfPpid,
  })

  const snap2ByPid = new Map(snap2.entries.map(e => [e.pid, e]))
  const snap2Pgids = new Set(snap2.entries.map(e => e.pgid))
  const finalPidsSet = new Set<number>(targets2.pids)
  const finalPgidsSet = new Set<number>(targets2.pgids)

  for (const pid of targets1.pids) {
    if (!targets2.protectedPids.has(pid) && (!snap2.ok || snap2ByPid.has(pid))) finalPidsSet.add(pid)
  }
  for (const pgid of targets1.pgids) {
    if (!targets2.protectedPgids.has(pgid) && (!snap2.ok || snap2Pgids.has(pgid))) finalPgidsSet.add(pgid)
  }

  const rootStillRelevant = validRoot !== undefined && (
    !snap2.ok || snap1.entries.length === 0 || snap2ByPid.has(validRoot) || snap2Pgids.has(validRoot)
  )
  const signaledKill = sendSignals(
    'SIGKILL',
    validRoot,
    { pids: finalPidsSet, pgids: finalPgidsSet, protectedPids: targets2.protectedPids, protectedPgids: targets2.protectedPgids },
    killFn,
    rootStillRelevant,
  )

  return {
    initialPids: targets1.pids,
    initialPgids: targets1.pgids,
    finalPids: [...finalPidsSet].sort((a, b) => a - b),
    finalPgids: [...finalPgidsSet].sort((a, b) => a - b),
    signaledTerm: true,
    signaledKill,
  }
}
