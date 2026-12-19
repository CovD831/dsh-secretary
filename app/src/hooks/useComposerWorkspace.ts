/** 总秘输入台设备与工作区上下文 Hook：持久化锁定工作区、跨机重置、目录去重与一键挂载。 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ComposerContextProps } from '../components/composer/types'
import { govApi } from '../lib/api-gov'
import type { ConnState } from '../lib/sse'
import type { FleetDeviceEntry, RelayNodeSummaryView, WorkspaceDef } from '../types'

const STORAGE_KEY = 'dsh.secretary.workspaceId'
const normDir = (p: string) => p.trim().replace(/\/+$/, '')

function makeSlugId(rawId: string | undefined, repoPath: string, usedIds: ReadonlySet<string>): string {
  const leaf = repoPath.replace(/\/+$/, '').split('/').filter(Boolean).pop() ?? 'project'
  const raw = (rawId || leaf).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '')
  const base = raw ? (/^[a-z]/.test(raw) ? raw : `ws-${raw}`) : 'ws-project'
  let id = base
  for (let n = 2; usedIds.has(id); n++) id = `${base}-${n}`
  return id
}

export async function registerWorkspaceDir(
  input: { readonly path: string; readonly id?: string; readonly baseBranch?: string; readonly editMode?: 'worktree' | 'in-place' | 'auto' },
  existing: readonly WorkspaceDef[],
): Promise<{ readonly workspace: WorkspaceDef; readonly items: readonly WorkspaceDef[]; readonly existed: boolean }> {
  const repo = input.path.trim()
  if (!repo) throw new Error('请填写目录绝对路径')
  const targetNorm = normDir(repo)
  const hit = existing.find(w => normDir(w.repository) === targetNorm)
  if (hit) return { workspace: hit, items: existing, existed: true }

  const id = makeSlugId(input.id, repo, new Set(existing.map(w => w.id)))
  const draft = { id, repository: repo, baseBranch: input.baseBranch?.trim() ?? '', editMode: input.editMode ?? 'auto' }
  const res = await govApi.putWorkspaces([...existing, draft as unknown as WorkspaceDef])
  const saved = res.items.find(w => w.id === id) ?? res.items[res.items.length - 1]
  if (!saved) throw new Error('工作区保存失败，未返回有效配置')
  return { workspace: saved, items: res.items, existed: false }
}

export interface UseComposerWorkspaceOptions {
  readonly workspaces: readonly WorkspaceDef[]
  readonly fleetKey: string
  readonly bootstrapped: boolean
  readonly conn: ConnState
  readonly fleetLabel: string
  readonly isLoopback: boolean
  readonly fleetEntries: readonly FleetDeviceEntry[]
  readonly relayNodes: readonly RelayNodeSummaryView[]
  readonly onSelectFleetKey: (key: string) => void
  readonly onSelectRelayNode: (nodeId: string) => void
  readonly onOpenFleet: () => void
  readonly onOpenMobilePair?: () => void
  readonly onUpdateWorkspaces: (next: readonly WorkspaceDef[]) => void
  readonly onToast: (msg: string) => void
}

export function useComposerWorkspace(opts: UseComposerWorkspaceOptions): ComposerContextProps {
  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState<string | undefined>(() => {
    try { return window.localStorage.getItem(STORAGE_KEY) || undefined } catch { return undefined }
  })
  const prevFleetRef = useRef(opts.fleetKey)
  const workspacesRef = useRef(opts.workspaces)
  workspacesRef.current = opts.workspaces

  const onSelectWorkspace = useCallback((id: string | undefined) => {
    const clean = id?.trim() || undefined
    setSelectedWorkspaceId(clean)
    try {
      if (clean) window.localStorage.setItem(STORAGE_KEY, clean)
      else window.localStorage.removeItem(STORAGE_KEY)
    } catch { /* ignore storage errors */ }
  }, [])

  useEffect(() => {
    if (prevFleetRef.current !== opts.fleetKey) {
      prevFleetRef.current = opts.fleetKey
      onSelectWorkspace(undefined)
    }
  }, [opts.fleetKey, onSelectWorkspace])

  useEffect(() => {
    if (!opts.bootstrapped || !selectedWorkspaceId) return
    if (!opts.workspaces.some(w => w.id === selectedWorkspaceId)) onSelectWorkspace(undefined)
  }, [opts.bootstrapped, selectedWorkspaceId, onSelectWorkspace, opts.workspaces])

  const { onUpdateWorkspaces } = opts
  const onAddWorkspaceFolder = useCallback(async (input: {
    readonly path: string; readonly id?: string; readonly baseBranch?: string; readonly editMode?: 'worktree' | 'in-place' | 'auto'
  }) => {
    const res = await registerWorkspaceDir(input, workspacesRef.current)
    if (!res.existed) onUpdateWorkspaces(res.items)
    onSelectWorkspace(res.workspace.id)
    return { workspace: res.workspace, existed: res.existed }
  }, [onSelectWorkspace, onUpdateWorkspaces])

  return useMemo(() => ({
    fleetLabel: opts.fleetLabel,
    activeFleetKey: opts.fleetKey,
    isLoopback: opts.isLoopback,
    conn: opts.conn,
    fleetEntries: opts.fleetEntries,
    relayNodes: opts.relayNodes,
    workspaces: opts.workspaces,
    selectedWorkspaceId,
    onSelectWorkspace,
    onSelectFleetKey: opts.onSelectFleetKey,
    onSelectRelayNode: opts.onSelectRelayNode,
    onOpenFleet: opts.onOpenFleet,
    onOpenMobilePair: opts.onOpenMobilePair,
    onAddWorkspaceFolder,
    onToast: opts.onToast,
  }), [
    opts.fleetLabel, opts.fleetKey, opts.isLoopback, opts.conn, opts.fleetEntries, opts.relayNodes,
    opts.workspaces, selectedWorkspaceId, onSelectWorkspace, opts.onSelectFleetKey,
    opts.onSelectRelayNode, opts.onOpenFleet, opts.onOpenMobilePair, onAddWorkspaceFolder, opts.onToast,
  ])
}
