/** 全局 ⌘K 命令面板：模糊跳转总秘、任意直连工位线程与高频快捷动作。 */
import { Search } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import type { ThreadRecord } from '../types'
import type { GovTabId } from './governance/GovernanceModal'

interface CmdItem {
  readonly id: string
  readonly label: string
  readonly hint: string
  readonly run: () => void
}

export function CmdKModal(props: {
  readonly threads: readonly ThreadRecord[]
  readonly onClose: () => void
  readonly onSelectChannel: (id: string) => void
  readonly onNewThread: () => void
  readonly onImportSession: () => void
  readonly onToggleDiff: () => void
  readonly onToggleTheme: () => void
  readonly onOpenGov: (tab: GovTabId) => void
}) {
  const [query, setQuery] = useState('')
  const [idx, setIdx] = useState(0)

  const items = useMemo<CmdItem[]>(() => {
    const base: CmdItem[] = [
      { id: 'act-new', label: '新建直连工位线程', hint: 'Action', run: props.onNewThread },
      { id: 'act-imp', label: '导入本机 Claude / Codex 历史会话', hint: 'Action', run: props.onImportSession },
      { id: 'act-sec', label: '切换到总秘频道', hint: 'Channel', run: () => props.onSelectChannel('secretary') },
      { id: 'act-diff', label: '打开 / 收起右侧 Live Diff 审查 (⌘⇧D)', hint: 'View', run: props.onToggleDiff },
      { id: 'act-theme', label: '切换日间暖宣纸 / 胡桃夜灯主题', hint: 'Theme', run: props.onToggleTheme },
      { id: 'act-wf', label: '打开工作流配方 (/ideate-ship, /council, /google-ops)', hint: 'Gov', run: () => props.onOpenGov('recipes') },
      { id: 'act-mod', label: '打开护栏规则 (Deposit)', hint: 'Gov', run: () => props.onOpenGov('modules') },
      { id: 'act-conn', label: '打开外部连接器与加密 Token 库 (GitHub / Cloudflare / 服务器)', hint: 'Gov', run: () => props.onOpenGov('connectors') },
      { id: 'act-mem', label: '打开长期记忆 (M1–M6)', hint: 'Gov', run: () => props.onOpenGov('memory') },
      { id: 'act-set', label: '打开模型、Magpie 同步与工位设置', hint: 'Gov', run: () => props.onOpenGov('settings') },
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
              placeholder="输入工位名称、工作区或动作…"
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
