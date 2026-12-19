import {
  Archive, ArrowUp, Bot, ChevronRight, Edit3, GitBranch, History, Laptop,
  MoreHorizontal, Plus, Search, Trash2, Users, X, Zap,
} from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { api } from '../../lib/api'
import { LOCAL_FLEET_KEY } from '../../lib/fleet-store'
import type { ConnState } from '../../lib/sse'
import { stripInlineMarkdown } from '../../lib/summary-cleaner'
import type { FeedEntry, FleetDeviceEntry, RelayNodeSummaryView, ThreadRecord, WorkspaceDef } from '../../types'

interface ProbeSummary { readonly online: boolean; readonly authenticated: boolean; readonly nodeName?: string; readonly pendingRulings: number }

interface MobileAgentsHomeProps {
  readonly conn: ConnState
  readonly fleetLabel: string
  readonly isLoopback: boolean
  readonly activeFleetKey: string
  readonly fleetEntries: readonly FleetDeviceEntry[]
  readonly relayNodes: readonly RelayNodeSummaryView[]
  readonly threads: readonly ThreadRecord[]
  readonly workspaces: readonly WorkspaceDef[]
  readonly rulingsCount: number
  readonly secretaryBusy: boolean
  readonly advancedMode?: boolean
  readonly latestFeed?: FeedEntry
  readonly onOpenSession: (id: string) => void
  readonly onQuickSendSecretary: (text: string) => Promise<void>
  readonly onGoFocus: () => void
  readonly onSelectFleetKey: (key: string) => void
  readonly onOpenFleet: () => void
  readonly onOpenNew: (workspaceId?: string) => void
  readonly onOpenRace: () => void
  readonly onOpenSwarm: () => void
  readonly onOpenImport: () => void
  readonly onOpenCmdK: () => void
  readonly onArchiveThread: (id: string) => void
  readonly onRenameThread: (id: string, title: string) => void
  readonly onDeleteThread: (id: string) => void
}

function threadDotClass(status: ThreadRecord['status']): string {
  if (status === 'running') return 'pulse-dot is-running'
  if (status === 'waiting_approval') return 'pulse-dot is-approval'
  if (status === 'resting') return 'pulse-dot is-resting'
  if (status === 'error') return 'pulse-dot is-error'
  return 'pulse-dot is-idle'
}

export function MobileAgentsHome(props: MobileAgentsHomeProps) {
  const [wsFilter, setWsFilter] = useState('')
  const [probes, setProbes] = useState<Record<string, ProbeSummary>>({})
  const [menuThread, setMenuThread] = useState<ThreadRecord | null>(null)
  const [renaming, setRenaming] = useState(false)
  const [renameVal, setRenameVal] = useState('')
  const [armedDelete, setArmedDelete] = useState(false)
  const [quickText, setQuickText] = useState('')
  const [sendingQuick, setSendingQuick] = useState(false)
  const [showLaunchSheet, setShowLaunchSheet] = useState(false)

  const showFleetStrip = props.fleetEntries.length > 0 || props.relayNodes.length > 1

  useEffect(() => {
    if (!showFleetStrip || props.fleetEntries.length === 0) return
    let alive = true
    void Promise.all(props.fleetEntries.map(async e => [e.key, await api.probeFleetEntry(e)] as const)).then(pairs => {
      if (!alive) return
      const next: Record<string, ProbeSummary> = {}
      for (const [k, v] of pairs) next[k] = v
      setProbes(next)
    })
    return () => { alive = false }
  }, [props.fleetEntries, showFleetStrip])

  const wsChips = useMemo(() => {
    const counts = new Map<string, number>()
    for (const th of props.threads) {
      const k = th.workspaceId || '__other__'
      counts.set(k, (counts.get(k) ?? 0) + 1)
    }
    return [...counts.entries()].map(([id, count]) => ({ id, label: id === '__other__' ? '其他目录' : id, count }))
  }, [props.threads])

  const filteredThreads = useMemo(() => (
    wsFilter ? props.threads.filter(t => (t.workspaceId || '__other__') === wsFilter) : props.threads
  ), [props.threads, wsFilter])

  const buckets = useMemo(() => {
    const needsYou: ThreadRecord[] = [], working: ThreadRecord[] = [], idle: ThreadRecord[] = []
    for (const th of filteredThreads) {
      if (th.status === 'waiting_approval' || th.status === 'error' || Boolean(th.lastReport?.needsBoss)) needsYou.push(th)
      else if (th.status === 'running') working.push(th)
      else idle.push(th)
    }
    idle.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
    return { needsYou, working, idle }
  }, [filteredThreads])

  const connDot = props.conn === 'open' ? 'conn-dot is-open' : props.conn === 'reconnecting' ? 'conn-dot is-err' : 'conn-dot is-warn'
  const secPreview = props.latestFeed?.text ? stripInlineMarkdown(props.latestFeed.text) : '总秘频道 · 统筹拆单与跨仓协调'
  const activeWsFilter = wsFilter && wsFilter !== '__other__' ? wsFilter : undefined

  const submitQuick = async () => {
    const text = quickText.trim()
    if (!text || sendingQuick) return
    setSendingQuick(true); setQuickText('')
    try { await props.onQuickSendSecretary(text) }
    catch { setQuickText(text) }
    finally { setSendingQuick(false) }
  }

  const renderRow = (th: ThreadRecord) => {
    const branchLabel = th.branch ? th.branch.replace(/^sec\//, '') : th.workspaceId || th.editMode
    const hasDiff = Boolean(th.diffStat && (th.diffStat.additions > 0 || th.diffStat.deletions > 0))
    return (
      <div
        key={th.id} className="mob-session-row" role="button" tabIndex={0}
        onClick={() => props.onOpenSession(th.id)}
        onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); props.onOpenSession(th.id) } }}
      >
        <div className="mob-row-main">
          <div className="mob-row-top">
            <span className={threadDotClass(th.status)} />
            <span className="mob-row-title">{th.title}</span>
          </div>
          <div className="mob-row-sub">
            <span className="mono mob-row-meta-txt">
              {th.harness}{branchLabel ? <><span aria-hidden="true"> · </span><GitBranch size={11} /> {branchLabel}</> : null}
            </span>
            {hasDiff && th.diffStat && (
              <span className="diff-stat-chip mono tabular">
                <span className="diff-stat-add">+{th.diffStat.additions}</span>
                <span className="diff-stat-del">-{th.diffStat.deletions}</span>
              </span>
            )}
          </div>
        </div>
        <button
          type="button" className="mob-thread-more" aria-label={`管理工位 ${th.title}`}
          onClick={e => { e.stopPropagation(); setMenuThread(th); setRenaming(false); setRenameVal(th.title); setArmedDelete(false) }}
        >
          <MoreHorizontal size={18} />
        </button>
      </div>
    )
  }

  return (
    <div className="mob-screen">
      <header className="mob-head">
        <div className="mob-head-left">
          <button type="button" className="mob-host-chip" onClick={props.onOpenFleet}>
            <span className={connDot} />
            <Laptop size={12} />
            <span className="mob-host-name">{props.fleetLabel}</span>
            <span aria-hidden="true">▾</span>
          </button>
        </div>
        <div className="mob-head-actions">
          <button type="button" className="btn btn-ghost mob-head-icon-btn" aria-label="快速搜索" onClick={props.onOpenCmdK}><Search size={18} /></button>
          <button type="button" className="btn btn-primary btn-sm mob-new-btn" onClick={() => props.onOpenNew(activeWsFilter)}><Plus size={14} /> 新建</button>
        </div>
      </header>

      <div className="mob-scroll">
        {showFleetStrip && (
          <div className="mob-hstrip" aria-label="多机切换">
            {props.isLoopback && (
              <button type="button" className={`mob-chip${props.activeFleetKey === LOCAL_FLEET_KEY ? ' is-active' : ''}`} onClick={() => props.onSelectFleetKey(LOCAL_FLEET_KEY)}>
                <span className="pulse-dot is-idle" /> 本机
              </button>
            )}
            {props.fleetEntries.map(entry => {
              const pr = probes[entry.key]
              const dotCls = !pr ? 'is-running' : !pr.online ? 'is-error' : !pr.authenticated ? 'is-approval' : 'is-idle'
              return (
                <button key={entry.key} type="button" className={`mob-chip${props.activeFleetKey === entry.key ? ' is-active' : ''}`} onClick={() => props.onSelectFleetKey(entry.key)}>
                  <span className={`pulse-dot ${dotCls}`} /><span>{pr?.nodeName || entry.nodeName}</span>
                  {pr && pr.pendingRulings > 0 && <span className="pill pill-rust tabular">待裁 {pr.pendingRulings}</span>}
                </button>
              )
            })}
            <button type="button" className="mob-chip" onClick={props.onOpenFleet}>+ 扫码加机</button>
          </div>
        )}

        {props.rulingsCount > 0 && (
          <button type="button" className="mob-attention-banner" onClick={props.onGoFocus}>
            <span>有 <strong className="tabular">{props.rulingsCount}</strong> 项待拍板审批，点击处理</span>
            <ChevronRight size={15} />
          </button>
        )}

        {wsChips.length > 0 && (
          <div className="mob-hstrip" role="tablist" aria-label="按工作区筛选">
            <button type="button" className={`mob-chip tabular${wsFilter === '' ? ' is-active' : ''}`} onClick={() => setWsFilter('')}>全部 ({props.threads.length})</button>
            {wsChips.map(ws => (
              <button key={ws.id} type="button" className={`mob-chip tabular${wsFilter === ws.id ? ' is-active' : ''}`} onClick={() => setWsFilter(ws.id)}>{ws.label} ({ws.count})</button>
            ))}
          </div>
        )}

        {buckets.needsYou.length > 0 && (
          <section className="mob-bucket">
            <div className="mob-bucket-head"><span className="pulse-dot is-approval" /> 需你拍板 <span className="tabular muted">{buckets.needsYou.length}</span></div>
            <div className="mob-list-group">{buckets.needsYou.map(renderRow)}</div>
          </section>
        )}

        {buckets.working.length > 0 && (
          <section className="mob-bucket">
            <div className="mob-bucket-head"><span className="pulse-dot is-running" /> 运行中 <span className="tabular muted">{buckets.working.length}</span></div>
            <div className="mob-list-group">{buckets.working.map(renderRow)}</div>
          </section>
        )}

        <section className="mob-bucket">
          <div className="mob-bucket-head"><span className="pulse-dot is-idle" /> 总秘与最近工位</div>
          <div className="mob-list-group">
            <button type="button" className="mob-session-row mob-sec-row" onClick={() => props.onOpenSession('secretary')}>
              <div className="mob-row-main">
                <div className="mob-row-top">
                  <span className={`pulse-dot ${props.secretaryBusy ? 'is-running' : 'is-idle'}`} /><Bot size={15} />
                  <span className="mob-row-title">总秘频道</span>
                  {props.rulingsCount > 0 && <span className="pill pill-rust tabular">待裁 {props.rulingsCount}</span>}
                </div>
                <div className="mob-row-sub"><span className="mob-row-meta-txt">{secPreview}</span></div>
              </div>
              <span className="mob-row-chevron"><ChevronRight size={16} className="muted" /></span>
            </button>
            {buckets.idle.map(renderRow)}
          </div>
        </section>

        {filteredThreads.length === 0 && (
          <div className="mob-empty-card">
            <p>暂无直连工位，可直接在下方发给总秘或新建工位</p>
            <button type="button" className="btn btn-primary btn-sm" onClick={() => props.onOpenNew(activeWsFilter)}><Plus size={14} /> 新建第一个工位</button>
          </div>
        )}
      </div>

      <div className="mob-home-quickbar">
        <div className="mob-home-quick-pod">
          <button type="button" className="mob-quick-plus" aria-label="快捷启动菜单" onClick={() => setShowLaunchSheet(true)}><Plus size={18} /></button>
          <input
            type="text" className="mob-quick-input" value={quickText} onChange={e => setQuickText(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); void submitQuick() } }}
            placeholder="向总秘快速发指令…"
          />
          <button type="button" className="mob-quick-send" aria-label="发送给总秘" disabled={!quickText.trim() || sendingQuick} onClick={() => void submitQuick()}>
            <ArrowUp size={17} />
          </button>
        </div>
      </div>

      {showLaunchSheet && (
        <div className="mob-sheet-backdrop" onClick={() => setShowLaunchSheet(false)}>
          <div className="mob-sheet" role="dialog" aria-modal="true" aria-label="新建与启动" onClick={e => e.stopPropagation()}>
            <div className="mob-sheet-head">
              <strong className="mob-sheet-title">快速启动</strong>
              <button type="button" className="btn btn-ghost mob-head-icon-btn" aria-label="关闭" onClick={() => setShowLaunchSheet(false)}><X size={16} /></button>
            </div>
            <div className="mob-sheet-body">
              <button type="button" className="mob-action-row" onClick={() => { setShowLaunchSheet(false); props.onOpenNew(activeWsFilter) }}><Plus size={16} /> 新建直连工位</button>
              {props.advancedMode && (
                <>
                  <button type="button" className="mob-action-row" onClick={() => { setShowLaunchSheet(false); props.onOpenRace() }}><Zap size={16} /> 多路赛马</button>
                  <button type="button" className="mob-action-row" onClick={() => { setShowLaunchSheet(false); props.onOpenSwarm() }}><Users size={16} /> 组建蜂群</button>
                </>
              )}
              <button type="button" className="mob-action-row" onClick={() => { setShowLaunchSheet(false); props.onOpenImport() }}><History size={16} /> 导入历史会话</button>
            </div>
          </div>
        </div>
      )}

      {menuThread && (
        <div className="mob-sheet-backdrop" onClick={() => setMenuThread(null)}>
          <div className="mob-sheet" role="dialog" aria-modal="true" aria-label="工位操作" onClick={e => e.stopPropagation()}>
            <div className="mob-sheet-head">
              <strong className="mob-sheet-title">{menuThread.title}</strong>
              <button type="button" className="btn btn-ghost mob-head-icon-btn" aria-label="关闭" onClick={() => setMenuThread(null)}><X size={16} /></button>
            </div>
            {renaming ? (
              <div className="mob-sheet-body">
                <input className="input" value={renameVal} onChange={e => setRenameVal(e.target.value)} autoFocus />
                <div className="mob-sheet-actions">
                  <button type="button" className="btn" onClick={() => setRenaming(false)}>取消</button>
                  <button type="button" className="btn btn-primary" onClick={() => { const t = renameVal.trim(); if (t) props.onRenameThread(menuThread.id, t); setMenuThread(null) }}>保存名称</button>
                </div>
              </div>
            ) : (
              <div className="mob-sheet-body">
                <button type="button" className="mob-action-row" onClick={() => setRenaming(true)}><Edit3 size={16} /> 重命名工位</button>
                <button type="button" className="mob-action-row" onClick={() => { props.onArchiveThread(menuThread.id); setMenuThread(null) }}><Archive size={16} /> 归档工位</button>
                <button type="button" className={`mob-action-row${armedDelete ? ' is-danger' : ''}`} onClick={() => { if (!armedDelete) setArmedDelete(true); else { props.onDeleteThread(menuThread.id); setMenuThread(null) } }}>
                  <Trash2 size={16} /> {armedDelete ? '再次点击确认永久删除' : '删除工位'}
                </button>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
