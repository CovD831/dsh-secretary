/** 顶栏待拍板速批浮层：承载审批裁决、工作流门禁与高优动态的快速处理。 */
import { X } from 'lucide-react'
import { useState } from 'react'
import type { IslandAttentionView, IslandGateView, IslandRulingView, IslandSourceLink } from '../lib/topbar-island.ts'
import type { ResolveRulingFn } from '../types.ts'
import { RulingOptions } from './composer/RulingOptions.tsx'

export interface TopbarFocusPopoverProps {
  readonly rulings: readonly IslandRulingView[]
  readonly gates: readonly IslandGateView[]
  readonly attentionRows: readonly IslandAttentionView[]
  readonly activeThreadId?: string
  readonly hiddenCount?: number
  readonly extraInboxCount?: number
  readonly onResolveRuling: ResolveRulingFn
  readonly onOpenThread?: (id: string) => void
  readonly onOpenTask?: (id: string) => void
  readonly onOpenWorkflows?: () => void
  readonly onWorkflowRefresh?: () => void
  readonly onFocusRefresh?: () => void
  readonly onOpenFocusDock: () => void
  readonly onClose: () => void
  readonly onToast?: (msg: string) => void
}

export function TopbarFocusPopover(props: TopbarFocusPopoverProps) {
  const [notes, setNotes] = useState<Record<string, string>>({})
  const [busyIds, setBusyIds] = useState<Record<string, boolean>>({})

  const setNote = (id: string, val: string) => setNotes(prev => ({ ...prev, [id]: val }))
  const clearNote = (id: string) => setNotes(prev => {
    if (!(id in prev)) return prev
    const next = { ...prev }
    delete next[id]
    return next
  })

  const runRuling = async (id: string, action: () => Promise<void>) => {
    if (busyIds[id]) return
    setBusyIds(prev => ({ ...prev, [id]: true }))
    try {
      await action()
      clearNote(id)
    } catch (err) {
      props.onToast?.(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyIds(prev => { const next = { ...prev }; delete next[id]; return next })
    }
  }

  const jumpToSource = (src: IslandSourceLink) => {
    props.onClose()
    if (src.kind === 'focus') props.onOpenFocusDock()
    else if (src.kind === 'thread') props.onOpenThread?.(src.id)
    else props.onOpenTask?.(src.id)
  }

  const extraCount = (props.hiddenCount ?? 0) + (props.extraInboxCount ?? 0)
  const isEmpty = props.rulings.length === 0 && props.gates.length === 0 && props.attentionRows.length === 0

  return (
    <div className="topbar-island-popover" data-testid="topbar-focus-popover" role="dialog" aria-modal="true" aria-label="顶栏待拍板速批">
      <div className="topbar-island-head">
        <span className="topbar-island-title">待你拍板与动态</span>
        <button type="button" className="btn btn-ghost btn-xs" aria-label="收起速批浮层" onClick={props.onClose}><X size={14} /></button>
      </div>

      <div className="topbar-island-body">
        {isEmpty && <div className="topbar-island-empty">当前没有待拍板或需关注动态</div>}

        {props.rulings.map(r => {
          const busy = Boolean(busyIds[r.id])
          const note = (notes[r.id] ?? '').trim() || undefined
          const showJump = Boolean(r.source && (r.source.kind !== 'thread' || r.source.id !== props.activeThreadId))
          const isAsk = r.kind !== 'tool_approval' && Boolean(r.options && r.options.length > 0)
          return (
            <div key={r.id} className="topbar-island-item" data-testid={`island-ruling-${r.id}`}>
              <div className="topbar-island-item-head">
                <div className="topbar-island-tags">
                  <span className="pill pill-rust">待裁决</span>
                  {r.toolName && <span className="pill mono">{r.toolName}</span>}
                </div>
                {showJump && r.source && (
                  <button
                    type="button" className="btn btn-ghost btn-xs topbar-island-jump"
                    data-testid={`island-jump-${r.id}`} title={r.source.title} onClick={() => jumpToSource(r.source!)}
                  >
                    <span className="topbar-island-jump-text">{r.source.title}</span>
                  </button>
                )}
              </div>
              <div className="topbar-island-question">{r.question}</div>
              {r.inputSummary && <pre className="tool-pre topbar-island-pre">{r.inputSummary}</pre>}
              {isAsk && r.options ? (
                <RulingOptions options={r.options} onSelect={(optId: string) => void runRuling(r.id, () => props.onResolveRuling(r.id, 'approve', false, undefined, optId))} />
              ) : (
                <>
                  <input type="text" className="input input-sm topbar-island-note" data-testid={`island-note-${r.id}`} value={notes[r.id] ?? ''} disabled={busy} onChange={e => setNote(r.id, e.target.value)} placeholder="可选：附上简短驳回理由…" />
                  <div className="topbar-island-actions">
                    <button type="button" className="btn btn-primary btn-xs" data-testid={`island-approve-once-${r.id}`} disabled={busy} onClick={() => void runRuling(r.id, () => props.onResolveRuling(r.id, 'approve', false, 'once'))}>允许本次</button>
                    {(r.maxGrantScope === 'thread' || r.maxGrantScope === 'persistent') && (
                      <button type="button" className="btn btn-xs" data-testid={`island-approve-thread-${r.id}`} disabled={busy} onClick={() => void runRuling(r.id, () => props.onResolveRuling(r.id, 'approve', false, 'thread'))}>本会话允许</button>
                    )}
                    {r.maxGrantScope === 'persistent' && (
                      <button type="button" className="btn btn-xs" data-testid={`island-approve-persistent-${r.id}`} disabled={busy} onClick={() => void runRuling(r.id, () => props.onResolveRuling(r.id, 'approve', false, 'persistent'))}>本工作区永久</button>
                    )}
                    <button type="button" className="btn btn-danger btn-xs" data-testid={`island-reject-${r.id}`} disabled={busy} onClick={() => void runRuling(r.id, () => props.onResolveRuling(r.id, 'reject', false, undefined, undefined, note))}>
                      {note ? '带理由拒绝' : '拒绝'}
                    </button>
                  </div>
                </>
              )}
            </div>
          )
        })}

        {props.gates.map(g => {
          const rid = g.rulingId
          const busy = Boolean(rid && busyIds[rid])
          const note = rid ? (notes[rid] ?? '').trim() || undefined : undefined
          const canRework = Boolean(g.canRework)
          return (
            <div key={g.key} className="topbar-island-item" data-testid={`island-gate-${g.key}`}>
              <div className="topbar-island-item-head">
                <div className="topbar-island-tags">
                  <span className="pill pill-brass">工作流门禁</span>
                  {g.recipeLabel && g.recipeLabel !== '工作流门禁' && <span className="topbar-island-label">{g.recipeLabel}</span>}
                </div>
                {props.onOpenWorkflows && (
                  <button type="button" className="btn btn-ghost btn-xs" data-testid={`island-gate-wf-${g.key}`} onClick={() => { props.onClose(); props.onOpenWorkflows?.() }}>流水线</button>
                )}
              </div>
              <div className="topbar-island-question">{g.stepTitle}</div>
              {g.gateNote && <div className="topbar-island-sub">{g.gateNote}</div>}
              {rid && (
                <>
                  <input type="text" className="input input-sm topbar-island-note" data-testid={`island-gate-note-${g.key}`} value={notes[rid] ?? ''} disabled={busy} onChange={e => setNote(rid, e.target.value)} placeholder={canRework ? '可选：附上微调意见或打回意见…' : '可选：附上微调意见或中止理由…'} />
                  <div className="topbar-island-actions">
                    <button type="button" className="btn btn-primary btn-xs" data-testid={`island-gate-approve-${g.key}`} disabled={busy} onClick={() => void runRuling(rid, async () => { await props.onResolveRuling(rid, 'approve', false, undefined, undefined, note); props.onFocusRefresh?.(); props.onWorkflowRefresh?.() })}>拍板放行</button>
                    <button type="button" className="btn btn-danger btn-xs" data-testid={`island-gate-reject-${g.key}`} disabled={busy} onClick={() => void runRuling(rid, async () => { await props.onResolveRuling(rid, 'reject', false, undefined, undefined, note); props.onFocusRefresh?.(); props.onWorkflowRefresh?.() })}>
                      {canRework ? (note ? '带意见打回' : '打回返工') : (note ? '带理由中止' : '中止流水线')}
                    </button>
                  </div>
                </>
              )}
            </div>
          )
        })}

        {props.attentionRows.map(row => (
          <div key={row.key} className="topbar-island-attn" data-testid={`island-attn-${row.key}`}>
            <div className="topbar-island-attn-main">
              <span className={`pill pill-${row.badgeTone}`}>{row.badgeLabel}</span>
              <span className="topbar-island-attn-title">{row.title}</span>
              {row.detail && <span className="topbar-island-attn-detail">{row.detail}</span>}
            </div>
            {!(row.targetKind === 'thread' && row.targetId === props.activeThreadId) && (
              <button
                type="button" className="btn btn-ghost btn-xs" data-testid={`island-attn-jump-${row.key}`}
                onClick={() => jumpToSource({ kind: row.targetKind, id: row.targetId, title: row.title })}
              >
                {row.targetKind === 'thread' ? '进入' : row.targetKind === 'focus' ? '前往处理' : '查看'}
              </button>
            )}
          </div>
        ))}
      </div>

      <div className="topbar-island-foot">
        <span className="topbar-island-extra">{extraCount > 0 ? `另有 ${extraCount} 项追踪/待办` : ''}</span>
        <button type="button" className="btn btn-ghost btn-xs" data-testid="island-open-dock" onClick={() => { props.onClose(); props.onOpenFocusDock() }}>打开完整待办栏</button>
      </div>
    </div>
  )
}
