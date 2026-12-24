import { ChevronDown, ChevronRight, Lock, Plug, Puzzle, Terminal, Unlock, Workflow } from 'lucide-react'
import { useMemo, useState, type ReactNode } from 'react'
import type { PublicMcpServerView } from '../../lib/api-ext'
import type { ApprovalGrant, PublicConnectorView, WatchItem, WorkflowRecipe } from '../../types'

type SurfaceId = 'connectors' | 'local' | 'mcp' | 'automation'

export interface PermissionsSurfaceListProps {
  readonly grants: readonly ApprovalGrant[]
  readonly connectors: readonly PublicConnectorView[]
  readonly mcpServers: readonly PublicMcpServerView[]
  readonly watches: readonly WatchItem[]
  readonly workflows: readonly WorkflowRecipe[]
  readonly loading: boolean
  readonly busyKey: string | null
  readonly onRevokeGrant: (grant: ApprovalGrant) => void
  readonly onToggleConnectorReadOnly: (conn: PublicConnectorView) => void
  readonly onToggleConnectorEnabled: (conn: PublicConnectorView) => void
  readonly onToggleMcpEnabled: (server: PublicMcpServerView) => void
  readonly onDisableWorkflow: (wf: WorkflowRecipe) => void
  readonly onCancelWatch: (watch: WatchItem) => void
}

const isConnectorGrant = (k: string) =>
  k.startsWith('connector:') || k.startsWith('connector-ssh:') || k.startsWith('connector-env:')
const isMcpGrant = (k: string) => k.startsWith('tool:mcp__')
const isRemoteConnector = (c: PublicConnectorView) => (c.kind ?? 'http') === 'http' || c.kind === 'ssh'
const isActiveWatch = (w: WatchItem) => w.status === 'active' || w.status === 'triggered' || w.status === 'snoozed'

const WATCH_KIND_LABEL: Record<WatchItem['kind'], string> = { reminder: '提醒', thread: '线程', url: '网页', command: '命令' }
const WATCH_STATUS_LABEL: Record<WatchItem['status'], string> = {
  active: '巡检中', triggered: '已触发', snoozed: '已延后', done: '已完成', cancelled: '已取消',
}

function GrantRow({ grant, busy, onRevoke }: {
  readonly grant: ApprovalGrant
  readonly busy: boolean
  readonly onRevoke: (grant: ApprovalGrant) => void
}) {
  return (
    <div className="perm-item" data-testid={`perm-grant-row-${grant.id}`}>
      <div className="perm-item-main">
        <div className="perm-item-title">{grant.label}</div>
        <div className="perm-item-meta">
          <span className={`pill ${grant.scope === 'thread' ? 'pill-slate' : 'pill-brass'}`}>
            {grant.scope === 'thread' ? '本会话' : '长期记住'}
          </span>
          <span className="tabular-nums">命中 {grant.hitCount} 次</span>
        </div>
      </div>
      <div className="perm-item-actions">
        <button type="button" className="btn btn-ghost btn-xs" data-testid={`perm-revoke-grant-${grant.id}`} disabled={busy} onClick={() => onRevoke(grant)}>
          撤销
        </button>
      </div>
    </div>
  )
}

function SurfaceSection(props: {
  readonly id: SurfaceId
  readonly icon: ReactNode
  readonly title: string
  readonly desc: string
  readonly count: number
  readonly expanded: boolean
  readonly onToggle: () => void
  readonly children: ReactNode
}) {
  return (
    <div className="perm-row" data-testid={`perm-surface-${props.id}`}>
      <button type="button" className="perm-row-head" data-testid={`perm-surface-toggle-${props.id}`} aria-expanded={props.expanded} onClick={props.onToggle}>
        <span className="perm-row-icon" aria-hidden="true">{props.icon}</span>
        <span className="perm-row-copy">
          <span className="perm-row-title">{props.title}</span>
          <span className="perm-row-desc">{props.desc}</span>
        </span>
        <span className="perm-row-meta">
          <span className="perm-count" data-testid={`perm-surface-count-${props.id}`}>{props.count}</span>
          {props.expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        </span>
      </button>
      {props.expanded && (
        <div className="perm-drawer" data-testid={`perm-surface-body-${props.id}`}>{props.children}</div>
      )}
    </div>
  )
}

export function PermissionsSurfaceList(props: PermissionsSurfaceListProps) {
  const [expanded, setExpanded] = useState<Partial<Record<SurfaceId, boolean>>>({})
  const toggle = (id: SurfaceId) => setExpanded(prev => ({ ...prev, [id]: !prev[id] }))

  const grouped = useMemo(() => {
    const connGrants: ApprovalGrant[] = []
    const mcpGrants: ApprovalGrant[] = []
    const localGrants: ApprovalGrant[] = []
    for (const g of props.grants) {
      if (isConnectorGrant(g.grantKey)) connGrants.push(g)
      else if (isMcpGrant(g.grantKey)) mcpGrants.push(g)
      else localGrants.push(g)
    }
    const remoteConnectors = props.connectors.filter(isRemoteConnector)
    return {
      connGrants, mcpGrants, localGrants, remoteConnectors,
      enabledConnCount: remoteConnectors.filter(c => c.enabled).length,
      enabledMcpCount: props.mcpServers.filter(s => s.enabled).length,
      enabledWorkflows: props.workflows.filter(w => w.enabled !== false),
      activeWatches: props.watches.filter(isActiveWatch),
    }
  }, [props.grants, props.connectors, props.mcpServers, props.workflows, props.watches])

  return (
    <section className="gov-section" data-setting-id="permissions-surfaces">
      <div className="gov-section-head">
        <h3 className="gov-section-title">管理权限</h3>
        <span className="gov-main-desc">{props.loading ? '正在同步各执行面状态…' : '按执行面展开查看已记住授权、连接锁与定时巡检'}</span>
      </div>
      <div className="perm-group">
        <SurfaceSection
          id="connectors" icon={<Plug size={15} />} title="连接器与远端主机"
          desc="HTTP 接口与 SSH 主机的已记住写授权、只读锁与启停"
          count={grouped.connGrants.length + grouped.enabledConnCount}
          expanded={Boolean(expanded.connectors)} onToggle={() => toggle('connectors')}
        >
          {grouped.connGrants.length === 0 && grouped.remoteConnectors.length === 0 && (
            <div className="perm-empty">暂无已启用连接器或连接器授权</div>
          )}
          {grouped.connGrants.map(g => (
            <GrantRow key={g.id} grant={g} busy={props.busyKey === `grant:${g.id}`} onRevoke={props.onRevokeGrant} />
          ))}
          {grouped.remoteConnectors.map(c => (
            <div key={c.id} className="perm-item" data-testid={`perm-conn-row-${c.id}`}>
              <div className="perm-item-main">
                <div className="perm-item-title">{c.name}</div>
                <div className="perm-item-meta">
                  <span className="pill">{c.kind === 'ssh' ? 'SSH' : 'HTTP'}</span>
                  <span className={`pill ${c.enabled ? 'pill-sage' : ''}`}>{c.enabled ? '已启用' : '已停用'}</span>
                  <span className={`pill ${c.readOnly ? 'pill-brass' : ''}`}>{c.readOnly ? '只读锁' : '允许写入'}</span>
                </div>
              </div>
              <div className="perm-item-actions">
                <button type="button" className="btn btn-ghost btn-xs" data-testid={`perm-conn-ro-${c.id}`} disabled={props.busyKey === `conn-ro:${c.id}`} onClick={() => props.onToggleConnectorReadOnly(c)}>
                  {c.readOnly ? <Lock size={12} /> : <Unlock size={12} />}
                  {c.readOnly ? '只读锁' : '可写'}
                </button>
                <button type="button" className="btn btn-ghost btn-xs" data-testid={`perm-conn-en-${c.id}`} disabled={props.busyKey === `conn-en:${c.id}`} onClick={() => props.onToggleConnectorEnabled(c)}>
                  {c.enabled ? '停用' : '启用'}
                </button>
              </div>
            </div>
          ))}
        </SurfaceSection>

        <SurfaceSection
          id="local" icon={<Terminal size={15} />} title="本地命令与文件写入"
          desc="Shell 命令、文件编辑/写入及其他非 MCP 本地工具的已记住授权"
          count={grouped.localGrants.length}
          expanded={Boolean(expanded.local)} onToggle={() => toggle('local')}
        >
          {grouped.localGrants.length === 0 && <div className="perm-empty">暂无已记住的本地命令或文件写入授权</div>}
          {grouped.localGrants.map(g => (
            <GrantRow key={g.id} grant={g} busy={props.busyKey === `grant:${g.id}`} onRevoke={props.onRevokeGrant} />
          ))}
        </SurfaceSection>

        <SurfaceSection
          id="mcp" icon={<Puzzle size={15} />} title="MCP 外部软件服务"
          desc="已记住的 MCP 工具授权与已接入服务的快捷启停"
          count={grouped.mcpGrants.length + grouped.enabledMcpCount}
          expanded={Boolean(expanded.mcp)} onToggle={() => toggle('mcp')}
        >
          {grouped.mcpGrants.length === 0 && props.mcpServers.length === 0 && (
            <div className="perm-empty">暂无已配置的 MCP 服务或工具授权</div>
          )}
          {grouped.mcpGrants.map(g => (
            <GrantRow key={g.id} grant={g} busy={props.busyKey === `grant:${g.id}`} onRevoke={props.onRevokeGrant} />
          ))}
          {props.mcpServers.map(s => (
            <div key={s.name} className="perm-item" data-testid={`perm-mcp-row-${s.name}`}>
              <div className="perm-item-main">
                <div className="perm-item-title">{s.name}</div>
                <div className="perm-item-meta">
                  <span className="pill">{s.transport}</span>
                  <span className={`pill ${s.enabled ? 'pill-sage' : ''}`}>{s.enabled ? '已启用' : '已停用'}</span>
                </div>
              </div>
              <div className="perm-item-actions">
                <button type="button" className="btn btn-ghost btn-xs" data-testid={`perm-mcp-en-${s.name}`} disabled={props.busyKey === `mcp:${s.name}`} onClick={() => props.onToggleMcpEnabled(s)}>
                  {s.enabled ? '停用' : '启用'}
                </button>
              </div>
            </div>
          ))}
        </SurfaceSection>

        <SurfaceSection
          id="automation" icon={<Workflow size={15} />} title="自动化流程与定时巡检"
          desc="当前处于启用状态的自动化流程与活跃定时巡检任务"
          count={grouped.enabledWorkflows.length + grouped.activeWatches.length}
          expanded={Boolean(expanded.automation)} onToggle={() => toggle('automation')}
        >
          {grouped.enabledWorkflows.length === 0 && grouped.activeWatches.length === 0 && (
            <div className="perm-empty">暂无启用中的自动化流程或活跃定时巡检</div>
          )}
          {grouped.enabledWorkflows.map(w => (
            <div key={w.id} className="perm-item" data-testid={`perm-wf-row-${w.id}`}>
              <div className="perm-item-main">
                <div className="perm-item-title">{w.name}</div>
                <div className="perm-item-meta">
                  <span className="pill pill-sage">流程已启用</span>
                  <span>{w.description}</span>
                </div>
              </div>
              <div className="perm-item-actions">
                <button type="button" className="btn btn-ghost btn-xs" data-testid={`perm-wf-disable-${w.id}`} disabled={props.busyKey === `wf:${w.id}`} onClick={() => props.onDisableWorkflow(w)}>
                  停用
                </button>
              </div>
            </div>
          ))}
          {grouped.activeWatches.map(w => (
            <div key={w.id} className="perm-item" data-testid={`perm-watch-row-${w.id}`}>
              <div className="perm-item-main">
                <div className="perm-item-title">{w.title}</div>
                <div className="perm-item-meta">
                  <span className="pill">{WATCH_KIND_LABEL[w.kind]}</span>
                  <span className="pill pill-brass">{WATCH_STATUS_LABEL[w.status]}</span>
                </div>
              </div>
              <div className="perm-item-actions">
                <button type="button" className="btn btn-ghost btn-xs" data-testid={`perm-watch-cancel-${w.id}`} disabled={props.busyKey === `watch:${w.id}`} onClick={() => props.onCancelWatch(w)}>
                  取消
                </button>
              </div>
            </div>
          ))}
        </SurfaceSection>
      </div>
    </section>
  )
}
