/** 全局 ⌘K 命令面板：模糊跳转总秘、任意直连工位线程与高频快捷动作。 */
import { Search } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import type { DiscoveredSkillView, PublicMcpServerView } from '../lib/api-ext'
import { requestGovSection, requestGovSubTab } from '../lib/gov-deep-link'
import type { DoctorReport, RulingItem, ThreadRecord } from '../types'
import type { GovTabId } from './governance/GovernanceModal'

interface CmdItem {
  readonly id: string
  readonly label: string
  readonly hint: string
  readonly run: () => void
}

export function CmdKModal(props: {
  readonly threads: readonly ThreadRecord[]
  readonly rulings?: readonly RulingItem[]
  readonly skills?: readonly DiscoveredSkillView[]
  readonly mcpServers?: readonly PublicMcpServerView[]
  readonly doctor?: DoctorReport | null
  readonly onClose: () => void
  readonly onSelectChannel: (id: string) => void
  readonly onNewThread: () => void
  readonly onImportSession: () => void
  readonly onToggleDiff: () => void
  readonly onToggleTheme: () => void
  readonly onOpenFocus?: () => void
  readonly onOpenGov: (tab: GovTabId) => void
}) {
  const [query, setQuery] = useState('')
  const [idx, setIdx] = useState(0)

  const items = useMemo<CmdItem[]>(() => {
    const docIssues = (props.doctor?.checks ?? []).filter(c => c.status === 'fail' || c.status === 'warn').length
    const base: CmdItem[] = [
      ...(props.rulings ?? []).map(r => ({
        id: `rul-${r.id}`,
        label: `待审批 · ${r.question || r.reason || r.toolName || '待拍板事项'}`,
        hint: 'Ruling · 待拍板',
        run: () => props.onOpenFocus?.(),
      })),
      { id: 'act-new', label: '新建直连工位线程', hint: 'Action', run: props.onNewThread },
      { id: 'act-imp', label: '导入本机 Claude / Codex 历史会话', hint: 'Action', run: props.onImportSession },
      { id: 'act-sec', label: '切换到总秘频道', hint: 'Channel', run: () => props.onSelectChannel('secretary') },
      { id: 'act-diff', label: '打开 / 收起右侧 Live Diff 审查 (⌘⇧D)', hint: 'View', run: props.onToggleDiff },
      { id: 'act-theme', label: '切换日间暖宣纸 / 胡桃夜灯主题', hint: 'Theme', run: props.onToggleTheme },
      { id: 'act-doc', label: '运行健康体检', hint: docIssues > 0 ? `${docIssues} 项待处理` : 'Doctor · 正常', run: () => { requestGovSubTab({ tab: 'settings', sub: 'ops' }); props.onOpenGov('settings') } },
      { id: 'act-wf', label: '打开工作流配方', hint: '设置 · 远期实验', run: () => { requestGovSection('ops', 'recipes-panel'); props.onOpenGov('recipes') } },
      { id: 'act-mod', label: '打开护栏与习惯规则', hint: '设置 · 运维实验', run: () => { requestGovSection('ops', 'modules-panel'); props.onOpenGov('modules') } },
      { id: 'act-gen', label: '打开通用设置 (主题 / 快捷键 / 对话跟进)', hint: '设置', run: () => { requestGovSection('general'); props.onOpenGov('settings') } },
      { id: 'act-conn', label: '打开连接器与外部服务', hint: '设置', run: () => props.onOpenGov('connectors') },
      { id: 'act-vault', label: '打开安全存储', hint: '设置', run: () => { requestGovSection('vault'); props.onOpenGov('connectors') } },
      { id: 'act-perm', label: '打开权限与审批策略', hint: '设置', run: () => { requestGovSection('permissions'); props.onOpenGov('settings') } },
      { id: 'act-mem', label: '打开记忆管理', hint: '设置', run: () => props.onOpenGov('memory') },
      { id: 'act-set', label: '打开模型与路由设置', hint: '设置', run: () => { requestGovSection('routing'); props.onOpenGov('settings') } },
      ...(props.skills ?? []).map(s => ({
        id: `sk-${s.source}-${s.name}`,
        label: `Skill · ${s.name}`,
        hint: `${s.enabled ? '已启用' : '停用'} · ${s.source}`,
        run: () => { requestGovSubTab({ tab: 'modules', sub: 'skills' }); props.onOpenGov('modules') },
      })),
      ...(props.mcpServers ?? []).map(m => ({
        id: `mcp-${m.name}`,
        label: `MCP · ${m.name}`,
        hint: `${m.enabled ? '已启用' : '停用'} · ${m.transport}`,
        run: () => { requestGovSubTab({ tab: 'connectors', sub: 'mcp' }); props.onOpenGov('connectors') },
      })),
      ...props.threads.map(th => ({
        id: `th-${th.id}`,
        label: th.title,
        hint: `${th.harness} · ${th.workspaceId ?? ''}`,
        run: () => props.onSelectChannel(th.id),
      })),
    ]
    const q = query.trim().toLowerCase()
    return q ? base.filter(it => `${it.label} ${it.hint}`.toLowerCase().includes(q)) : base
  }, [props, query])

  useEffect(() => { setIdx(0) }, [query])

  return (
    <div className="modal-backdrop" onClick={props.onClose}>
      <div className="modal-card" onClick={e => e.stopPropagation()} role="dialog" aria-modal="true" aria-label="快速跳转面板">
        <div className="modal-head">
          <span className="topbar-group btn-grow">
            <Search size={14} className="muted" />
            <input
              autoFocus
              className="input input-sm"
              value={query}
              onChange={e => setQuery(e.target.value)}
              placeholder="输入工位、审批、Skill、MCP、Doctor 或动作…"
              onKeyDown={e => {
                if (e.key === 'Escape') { e.preventDefault(); props.onClose() }
                else if (e.key === 'ArrowDown' && items.length) { e.preventDefault(); setIdx(i => (i + 1) % items.length) }
                else if (e.key === 'ArrowUp' && items.length) { e.preventDefault(); setIdx(i => (i - 1 + items.length) % items.length) }
                else if (e.key === 'Enter' && items[idx]) { e.preventDefault(); items[idx]!.run(); props.onClose() }
              }}
            />
          </span>
        </div>
        <div className="modal-body">
          <div className="cmdk-list">
            {items.length === 0 ? <div className="muted">无匹配项</div> : items.map((it, i) => (
              <button
                key={it.id}
                type="button"
                className={`cmdk-item${i === idx ? ' is-selected' : ''}`}
                onClick={() => { it.run(); props.onClose() }}
              >
                <span>{it.label}</span>
                <span className="muted mono">{it.hint}</span>
              </button>
            ))}
          </div>
        </div>
      </div>
    </div>
  )
}
