/** 《工作区门牌簿》与《工位工牌卡 & 现场终端卷宗》抽屉组件。 */
import { useEffect, useRef, useState } from 'react'
import type { TicketTranscriptView } from '../app/transcript-reader.ts'
import type { SettingsView } from '../app/views/settings.ts'
import type { TicketListView } from '../app/views/tickets.ts'
import { DiegeticModal, OFFICE_THEME, officeCall } from './office-api.tsx'
import {
  DIEGETIC_SUBCARD, DIEGETIC_WALNUT_CARD, DS, PIXEL_MONO_FONT, SECTION_TITLE_STYLE,
  chipButtonStyle, nineSliceButtonStyle, statusBannerStyle,
} from './ui-skin.tsx'

export type WorkerDrawerMode = 'doorplate' | 'worker' | null
type TicketItem = TicketListView['items'][number]

export interface WorkerDrawerProps {
  readonly mode: WorkerDrawerMode
  readonly workspaceId: string
  readonly settings: SettingsView | null
  readonly tickets: readonly TicketItem[]
  readonly allTickets?: readonly TicketItem[]
  readonly selectedTicketId: string | null
  readonly streamTick: number
  readonly onSelectWorkspace: (workspaceId: string) => void
  readonly onSelectTicket: (ticketId: string) => void
  readonly onManageWorkspaces?: () => void
  readonly onChanged: () => void
  readonly onClose: () => void
}

function matchesRoom(t: TicketItem, roomId: string, repo?: string): boolean {
  if (roomId === 'default') return !t.workspace || t.workspace === 'default'
  return t.workspace === roomId || (!t.workspace && Boolean(repo) && Boolean(t.directory?.startsWith(repo!)))
}

function summarizeRoom(pool: readonly TicketItem[], roomId: string, repo?: string) {
  const list = pool.filter(t => matchesRoom(t, roomId, repo))
  const subagents = list.reduce((sum, t) => sum + (t.subagents?.length ?? 0), 0)
  const actionOf = (t: TicketItem) => 'action' in t ? t.action : undefined
  const needs = list.some(t => t.stage === 'person' && actionOf(t) !== 'blocked' && actionOf(t) !== 'failed')
  const stuck = list.some(t => t.stage === 'person' || actionOf(t) === 'blocked' || actionOf(t) === 'failed')
  const working = list.some(t => t.stage === 'working')
  const label = needs ? '待拍板' : stuck ? '受阻' : working ? '执行中' : '空闲'
  const color = needs ? OFFICE_THEME.needsDecision : stuck ? OFFICE_THEME.stuck : working ? OFFICE_THEME.working : OFFICE_THEME.parchmentSoft
  return { count: list.length, subagents, label, color }
}

const KIND_COLOR: Record<string, string> = {
  tool_call: OFFICE_THEME.working, tool_result: OFFICE_THEME.done, gate: OFFICE_THEME.needsDecision,
  spine: OFFICE_THEME.borderGold, assistant: OFFICE_THEME.inkCream, user: OFFICE_THEME.stuck,
}

export function WorkerDrawer({
  mode, workspaceId, settings, tickets, allTickets, selectedTicketId, streamTick,
  onSelectWorkspace, onSelectTicket, onManageWorkspaces, onChanged, onClose,
}: WorkerDrawerProps) {
  const [endedTickets, setEndedTickets] = useState<TicketItem[]>([])
  const [transcript, setTranscript] = useState<TicketTranscriptView | null>(null)
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [pinnedToBottom, setPinnedToBottom] = useState(true)
  const [confirmStopId, setConfirmStopId] = useState<string | null>(null)
  const pinnedRef = useRef(true)
  const logRef = useRef<HTMLDivElement | null>(null)

  const roomRepo = workspaceId === 'default'
    ? settings?.environment.root
    : settings?.blocks.workspaces.value?.find(w => w.id === workspaceId)?.repository

  useEffect(() => {
    if (mode !== 'worker') { setEndedTickets([]); return }
    let cancelled = false
    void officeCall('GET tickets', { query: { state: 'ended', limit: 20 } })
      .then(res => { if (!cancelled) setEndedTickets(res.items.filter(t => matchesRoom(t, workspaceId, roomRepo))) })
      .catch(() => { if (!cancelled) setEndedTickets([]) })
    return () => { cancelled = true }
  }, [mode, workspaceId, roomRepo, streamTick])

  const mergedTickets = [...tickets, ...endedTickets.filter(e => !tickets.some(t => t.id === e.id))]
  const activeTicket = mergedTickets.find(t => t.id === selectedTicketId) ?? mergedTickets[0] ?? null
  const activeId = activeTicket?.id ?? null
  const stageText = activeTicket ? ('action' in activeTicket ? `${activeTicket.stage}/${activeTicket.action}` : activeTicket.stage) : ''

  useEffect(() => { pinnedRef.current = true; setPinnedToBottom(true); setConfirmStopId(null) }, [mode, activeId])

  useEffect(() => {
    if (mode !== 'worker' || !activeId) { setTranscript(null); return }
    let cancelled = false
    setLoading(true); setError(null)
    void officeCall('GET tickets/:id/transcript', { id: activeId, query: { limit: 80 } })
      .then(res => { if (!cancelled) setTranscript(res) })
      .catch(err => { if (!cancelled) setError(err instanceof Error ? err.message : String(err)) })
      .finally(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true }
  }, [mode, activeId, streamTick])

  useEffect(() => {
    if (pinnedRef.current && logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight
  }, [transcript])

  if (!mode) return null

  if (mode === 'doorplate') {
    const configured = settings?.blocks.workspaces.value ?? []
    const defaultRepo = settings?.environment.root ?? '主工作区'
    const rooms = [{ id: 'default', repository: defaultRepo, isolation: '默认主室' }, ...configured.map(w => ({ id: w.id, repository: w.repository, isolation: w.isolation }))]
    return (
      <DiegeticModal open variant="walnut" title="工作区门牌簿" subtitle="点击房间即可切换视角" width={720} onClose={onClose}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: DS.space.md }}>
          {onManageWorkspaces && (
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10 }}>
              <span style={{ fontSize: DS.font.body, color: OFFICE_THEME.parchmentSoft }}>直接在本地新增目录或调整隔离、验证配置</span>
              <button type="button" className="dsh-px-btn" style={nineSliceButtonStyle(false, false, 'gold')} onClick={onManageWorkspaces}>+ 新增 / 管理工作区</button>
            </div>
          )}
          {rooms.map(room => {
            const current = room.id === workspaceId, roomStat = summarizeRoom(allTickets ?? tickets, room.id, room.repository)
            return (
              <button key={room.id} type="button" className="dsh-chip" onClick={() => { onSelectWorkspace(room.id); onClose() }} style={{
                ...DIEGETIC_SUBCARD, textAlign: 'left', padding: '12px 16px', cursor: 'pointer', width: '100%',
                backgroundColor: current ? '#3A2E28' : OFFICE_THEME.bgDeep,
                borderColor: current ? OFFICE_THEME.borderGold : OFFICE_THEME.borderWood,
                display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, borderRadius: DS.radius.lg,
              }}>
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontSize: 15, fontWeight: 700, color: OFFICE_THEME.inkCream }}>{room.id}</div>
                  <div style={{ fontSize: DS.font.mono, fontFamily: PIXEL_MONO_FONT, color: OFFICE_THEME.parchmentSoft, marginTop: 4, overflowWrap: 'anywhere' }}>{room.repository}</div>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', justifyContent: 'flex-end', flexShrink: 0 }}>
                  <span style={{ color: roomStat.color, background: OFFICE_THEME.bgPanel, border: `1px solid ${roomStat.color}`, padding: '2px 8px', borderRadius: DS.radius.sm, fontSize: DS.font.caption, fontWeight: 600 }}>{roomStat.label}</span>
                  {roomStat.subagents > 0 && <span style={{ background: OFFICE_THEME.bgPanel, border: `1px solid ${OFFICE_THEME.borderGold}`, color: OFFICE_THEME.borderGold, padding: '2px 8px', borderRadius: DS.radius.sm, fontSize: DS.font.caption }}>+{roomStat.subagents} 子代理</span>}
                  <span style={{ background: OFFICE_THEME.bgPanel, border: `1px solid ${OFFICE_THEME.borderWood}`, padding: '2px 8px', borderRadius: DS.radius.sm, fontSize: DS.font.caption, color: OFFICE_THEME.parchment }}>{roomStat.count} 工单</span>
                  <span style={{ background: OFFICE_THEME.woodDark, border: `1px solid ${OFFICE_THEME.woodMid}`, padding: '2px 8px', borderRadius: DS.radius.sm, fontSize: DS.font.caption, color: OFFICE_THEME.inkCream }}>{room.isolation}</span>
                  {current && <span style={{ color: OFFICE_THEME.borderGold, fontSize: DS.font.caption, fontWeight: 700 }}>当前房间</span>}
                </div>
              </button>
            )
          })}
        </div>
      </DiegeticModal>
    )
  }

  const runAction = async (kind: 'retry' | 'stop') => {
    if (!activeTicket || busy) return
    setBusy(true); setError(null)
    try {
      if (kind === 'retry') await officeCall('POST tickets/:id/retry', { id: activeTicket.id })
      else await officeCall('POST tickets/:id/stop', { id: activeTicket.id })
      onChanged()
    } catch (err) { setError(err instanceof Error ? err.message : String(err)) } finally { setBusy(false) }
  }

  return (
    <DiegeticModal open variant="walnut" title="工位工牌卡 & 现场终端卷宗"
      subtitle={activeTicket ? `${workspaceId} · ${activeTicket.id} · ${stageText}` : `${workspaceId} · 暂无活跃工单`} width={940} onClose={onClose}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: DS.space.md }}>
        {mergedTickets.length > 1 && (
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            {mergedTickets.map(t => (
              <button key={t.id} type="button" className="dsh-chip" onClick={() => onSelectTicket(t.id)}
                style={{ ...chipButtonStyle(t.id === activeTicket?.id), opacity: t.state === 'ended' && t.id !== activeTicket?.id ? 0.78 : 1 }}>
                {t.title || t.id}{(t.subagents?.length ?? 0) > 0 ? ` (+${t.subagents!.length})` : ''}{t.state === 'ended' ? ' · 已结束' : ''}
              </button>
            ))}
          </div>
        )}

        {activeTicket ? (
          <div style={{ ...DIEGETIC_WALNUT_CARD, display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 14 }}>
            <div style={{ minWidth: 0 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <strong style={{ fontSize: 15, color: OFFICE_THEME.inkCream }}>{activeTicket.title}</strong>
                <span style={{ background: OFFICE_THEME.woodDark, color: OFFICE_THEME.borderGold, border: `1px solid ${OFFICE_THEME.borderGold}`, borderRadius: DS.radius.sm, padding: '2px 8px', fontSize: DS.font.caption }}>{stageText}</span>
              </div>
              <p style={{ margin: '8px 0 0', fontSize: DS.font.body, color: OFFICE_THEME.parchmentSoft }}>{activeTicket.summary || activeTicket.note?.text || '工蜂正在执行任务…'}</p>
            </div>
            <div style={{ display: 'flex', gap: 8, flexShrink: 0 }}>
              <button type="button" className="dsh-px-btn" disabled={busy || !activeTicket.actions.retry} onClick={() => void runAction('retry')} style={nineSliceButtonStyle(false, busy || !activeTicket.actions.retry, 'warn', 'sm')}>重试</button>
              {confirmStopId === activeTicket.id ? (
                <>
                  <button type="button" className="dsh-px-btn" disabled={busy} onClick={() => { setConfirmStopId(null); void runAction('stop') }} style={nineSliceButtonStyle(false, busy, 'danger', 'sm')}>确认停止？</button>
                  <button type="button" className="dsh-px-btn dsh-px-ghost" disabled={busy} onClick={() => setConfirmStopId(null)} style={nineSliceButtonStyle(false, busy, 'ghost', 'sm')}>取消</button>
                </>
              ) : (
                <button type="button" className="dsh-px-btn" disabled={busy || !activeTicket.actions.stop} onClick={() => setConfirmStopId(activeTicket.id)} style={nineSliceButtonStyle(false, busy || !activeTicket.actions.stop, 'danger', 'sm')}>停止</button>
              )}
            </div>
          </div>
        ) : <p style={{ color: OFFICE_THEME.parchmentSoft, margin: 0 }}>当前工作区暂无工单。</p>}

        {activeTicket && (activeTicket.subagents?.length ?? 0) > 0 && (
          <div aria-label="活跃嵌套子代理" style={{ ...DIEGETIC_WALNUT_CARD, padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div style={SECTION_TITLE_STYLE}>活跃嵌套子代理 ({activeTicket.subagents!.length})</div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              {activeTicket.subagents!.map(sub => (
                <span key={sub.id} title={`${sub.id} · parent=${sub.parentSessionId} · L${sub.depth}${sub.preset ? ` · ${sub.preset}` : ''}${sub.model ? ` · ${sub.model}` : ''}`} style={{
                  display: 'inline-flex', alignItems: 'center', gap: 6, padding: '4px 10px', borderRadius: DS.radius.md, fontSize: DS.font.caption,
                  fontFamily: PIXEL_MONO_FONT, background: OFFICE_THEME.bgDeep, border: `1px solid ${OFFICE_THEME.borderWood}`, color: OFFICE_THEME.inkCream,
                }}>
                  <span style={{ width: 7, height: 7, borderRadius: '50%', display: 'inline-block', background: sub.status === 'running' ? OFFICE_THEME.working : OFFICE_THEME.parchmentSoft }} />
                  <strong style={{ color: OFFICE_THEME.borderGold }}>L{sub.depth}</strong>
                  <span>{sub.id.length > 16 ? `…${sub.id.slice(-12)}` : sub.id}</span>
                  {sub.model && <span style={{ color: OFFICE_THEME.parchment }}>· {sub.model}</span>}
                  {sub.preset && <span style={{ color: OFFICE_THEME.parchmentSoft }}>· {sub.preset}</span>}
                </span>
              ))}
            </div>
          </div>
        )}

        <div style={{ position: 'relative' }}>
          <div ref={logRef} aria-label="现场终端卷宗" className="dsh-modal-scroll"
            onScroll={e => { const el = e.currentTarget, near = el.scrollHeight - el.scrollTop - el.clientHeight < 48; pinnedRef.current = near; if (near !== pinnedToBottom) setPinnedToBottom(near) }}
            style={{ ...DIEGETIC_SUBCARD, padding: 14, height: 340, overflowY: 'auto', fontSize: DS.font.mono, lineHeight: 1.55, fontFamily: PIXEL_MONO_FONT }}>
            {loading && !transcript && <div style={{ color: OFFICE_THEME.parchmentSoft }}>读取现场终端卷宗中…</div>}
            {error && <div style={statusBannerStyle('error')}>{error}</div>}
            {transcript && (transcript.entries?.length ?? 0) === 0 && <div style={{ color: OFFICE_THEME.parchmentSoft }}>暂无脱敏终端轨迹。</div>}
            {transcript?.entries.map(entry => (
              <div key={entry.id} style={{ padding: '6px 0', borderBottom: `1px solid ${OFFICE_THEME.borderWood}` }}>
                <span style={{ color: OFFICE_THEME.parchmentSoft, marginRight: 8 }}>{entry.at}</span>
                <span style={{ color: KIND_COLOR[entry.kind] ?? OFFICE_THEME.inkCream, fontWeight: 700, marginRight: 8 }}>[{entry.kind}]</span>
                <span>{entry.summary}</span>
                {entry.detail && <pre style={{ margin: '6px 0 0 16px', color: OFFICE_THEME.parchment, whiteSpace: 'pre-wrap', fontSize: DS.font.caption }}>{entry.detail}</pre>}
              </div>
            ))}
          </div>
          {!pinnedToBottom && (transcript?.entries.length ?? 0) > 0 && (
            <button type="button" className="dsh-px-btn" aria-label="滚回日志底部"
              onClick={() => { pinnedRef.current = true; setPinnedToBottom(true); if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight }}
              style={{ ...nineSliceButtonStyle(true, false, 'active', 'sm'), position: 'absolute', right: 16, bottom: 14 }}>↓ 回到底部</button>
          )}
        </div>
      </div>
    </DiegeticModal>
  )
}
