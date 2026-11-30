/** 左下 384×480 秘书立绘与底部 9-Slice 铆钉木金对话框：日常对话态与单栈待裁拍板态切换。 */
import { type RefObject, useEffect, useMemo, useRef, useState } from 'react'
import type { AvatarPackSummary } from '../app/avatar-pipeline.ts'
import type { FourWayAttribution, RulingDecision, RulingItem, RulingOrigin } from '../app/ruling-queue.ts'
import type { SecretaryExpression, SecretaryFeedEntry } from '../app/tools/secretary-core.ts'
import { OFFICE_THEME } from './office-api.tsx'
import { formatDialogSegments, stripDialogMarkdown, toolPhaseLabel, type SecretaryStreamState } from './secretary-stream.ts'
import { DS, NINE_SLICE_PANEL, NINE_SLICE_SLOT, PIXEL_UI_FONT, chipButtonStyle, nineSliceButtonStyle } from './ui-skin.tsx'

export interface NpcDialogProps {
  readonly feed: readonly SecretaryFeedEntry[]; readonly activeRuling: RulingItem | null; readonly pendingCount: number
  readonly avatar: AvatarPackSummary | null; readonly hasWorkingTickets: boolean; readonly gateBlocked: boolean
  readonly secretaryThinking?: boolean; readonly liveStream?: SecretaryStreamState | null
  readonly pendingBossText?: string | null; readonly pendingAck?: string | null
  readonly collapsed?: boolean; readonly collapsedLeft?: number; readonly inputRef?: RefObject<HTMLInputElement>
  readonly onSendMessage: (text: string, options?: { deepThink?: boolean }) => Promise<void>
  readonly onDecideRuling: (input: { id: string; decision: RulingDecision; optionId?: string; attribution?: FourWayAttribution; note?: string; captureAsRule?: boolean }) => Promise<void>
  readonly onOpenHandover: (entry: SecretaryFeedEntry) => void
  readonly onExpand?: () => void; readonly onCollapse?: () => void
}

const ORIGIN_LABELS: Record<RulingOrigin, string> = { secretary_ask: '秘书请示', dsh_approval: '沙箱越界审批', system_escalation: '系统熔断 / 未知副作用' }
const ATTRIBUTIONS: readonly { value: FourWayAttribution; label: string }[] = [
  { value: 'missing_rule', label: '缺规则 (missing_rule)' }, { value: 'wrong_rule', label: '错规则 (wrong_rule)' },
  { value: 'unmeasurable', label: '不可测 (unmeasurable)' }, { value: 'rule_conflict', label: '规则冲突 (rule_conflict)' },
]
const isSystemNotice = (entry: SecretaryFeedEntry): boolean => entry.kind === 'memory_receipt' || entry.id.startsWith('sys-pause-')

export function resolveSecretaryMood(
  activeRuling: RulingItem | null, gateBlocked: boolean, hasWorkingTickets: boolean, feed: readonly SecretaryFeedEntry[], secretaryThinking = false,
): SecretaryExpression {
  if (activeRuling || gateBlocked) return 'concerned'
  if (secretaryThinking) return 'neutral'
  if (hasWorkingTickets) return 'working'
  for (let i = feed.length - 1; i >= 0; i--) {
    const entry = feed[i]!
    if (!isSystemNotice(entry) && entry.role === 'secretary' && entry.expression) return entry.expression
  }
  return 'neutral'
}

export function NpcDialog({
  feed, activeRuling, pendingCount, avatar, hasWorkingTickets, gateBlocked,
  secretaryThinking = false, liveStream = null, pendingBossText = null, pendingAck = null, collapsed = false, collapsedLeft = 244, inputRef,
  onSendMessage, onDecideRuling, onOpenHandover, onExpand, onCollapse,
}: NpcDialogProps) {
  const [draft, setDraft] = useState(''), [deepThink, setDeepThink] = useState(false)
  const [selectedOption, setSelectedOption] = useState<string | undefined>(undefined), [note, setNote] = useState('')
  const [attribution, setAttribution] = useState<FourWayAttribution>('missing_rule'), [captureAsRule, setCaptureAsRule] = useState(false)
  const [historyOpen, setHistoryOpen] = useState(false), [busy, setBusy] = useState(false), [dots, setDots] = useState(1), [error, setError] = useState<string | null>(null)
  const historyRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => { setSelectedOption(undefined); setNote(''); setAttribution('missing_rule'); setCaptureAsRule(false) }, [activeRuling?.id])

  useEffect(() => {
    if (!historyOpen) return
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopImmediatePropagation?.(); setHistoryOpen(false) } }
    const onDown = (e: globalThis.MouseEvent) => {
      const el = e.target as HTMLElement | null
      if (historyRef.current && !historyRef.current.contains(el) && !el?.closest?.('[data-history-toggle]')) setHistoryOpen(false)
    }
    window.addEventListener('keydown', onKey, true); window.addEventListener('mousedown', onDown)
    return () => { window.removeEventListener('keydown', onKey, true); window.removeEventListener('mousedown', onDown) }
  }, [historyOpen])

  useEffect(() => {
    if (!secretaryThinking) { setDots(1); return }
    const t = setInterval(() => setDots(d => (d % 3) + 1), 380)
    return () => clearInterval(t)
  }, [secretaryThinking])

  useEffect(() => { if (historyOpen && historyRef.current) historyRef.current.scrollTop = historyRef.current.scrollHeight }, [historyOpen, feed.length])

  const mood = resolveSecretaryMood(activeRuling, gateBlocked, hasWorkingTickets, feed, secretaryThinking)
  const portraitSrc = avatar?.portraitUrls[mood] ?? `/assets/f1-proof/portrait_${mood}.png`
  const latestSayIdx = useMemo(() => {
    const tail = feed[feed.length - 1]
    if (tail && tail.role === 'secretary' && tail.id.startsWith('sys-pause-')) return feed.length - 1
    for (let i = feed.length - 1; i >= 0; i--) {
      const entry = feed[i]!
      if (entry.role === 'secretary' && !isSystemNotice(entry)) return i
    }
    return -1
  }, [feed])
  const latestSay = latestSayIdx >= 0 ? feed[latestSayIdx] : undefined
  const repliedBossText = useMemo(() => {
    for (let i = latestSayIdx - 1; i >= 0; i--) {
      if (isSystemNotice(feed[i]!)) continue
      return feed[i]!.role === 'boss' ? feed[i]!.text : null
    }
    return null
  }, [feed, latestSayIdx])
  const latestHandover = useMemo(() => [...feed].reverse().find(e => e.kind === 'handover' && e.handover), [feed])
  const effectiveOption = selectedOption ?? activeRuling?.options.find(o => o.recommended)?.id ?? activeRuling?.options[0]?.id
  const isNegativeApprovalOption = activeRuling?.kind !== 'secretary_ask'
    && /^(?:reject|deny|veto|block|opt[-_]?deny|opt[-_]?reject)$/i.test(effectiveOption?.trim() ?? '')
  const isCollapsed = Boolean(collapsed) && !activeRuling && !gateBlocked && !secretaryThinking
  const latestText = latestSay?.text ?? '老板好，办公室已就绪。点按场景器物可查阅卷宗，或直接在此吩咐任务。'
  const renderText = (raw: string) => formatDialogSegments(raw).map((seg, i) => seg.bold ? <strong key={i} style={{ color: OFFICE_THEME.borderGold }}>{seg.text}</strong> : seg.text)

  const handleSend = async () => {
    const text = draft.trim(); if (!text || busy) return
    const useDeep = deepThink
    setBusy(true); setError(null); setDraft(''); setDeepThink(false)
    try { await onSendMessage(text, useDeep ? { deepThink: true } : undefined) }
    catch (err) { setDraft(text); setDeepThink(useDeep); setError(err instanceof Error ? err.message : String(err)) }
    finally { setBusy(false) }
  }

  const handleDecide = async (decision: RulingDecision) => {
    if (!activeRuling || busy) return
    setBusy(true); setError(null)
    try {
      await onDecideRuling({ id: activeRuling.id, decision, optionId: effectiveOption, attribution, note: note.trim() || undefined, captureAsRule })
      setNote(''); setSelectedOption(undefined); setCaptureAsRule(false)
    } catch (err) { setError(err instanceof Error ? err.message : String(err)) } finally { setBusy(false) }
  }

  const panelBox = { ...NINE_SLICE_PANEL, display: 'flex' as const, textShadow: 'none' }
  const inputBox = {
    backgroundColor: OFFICE_THEME.bgDeep, border: `1px solid ${OFFICE_THEME.borderWood}`, borderRadius: DS.radius.md,
    flex: 1, height: DS.controlH.md, color: OFFICE_THEME.inkCream, padding: '0 12px',
    fontFamily: PIXEL_UI_FONT, fontSize: DS.font.body, outline: 'none', textShadow: 'none', boxSizing: 'border-box' as const,
  }
  const btnGold = nineSliceButtonStyle(false, busy || !draft.trim(), 'gold')
  const btnPaper = nineSliceButtonStyle(false, false, 'parchment', 'sm')

  return (
    <div style={isCollapsed ? { position: 'absolute', left: collapsedLeft, right: 298, bottom: 12, zIndex: 20 } : { position: 'absolute', left: 0, right: 0, bottom: 0, zIndex: 20 }}>
      {historyOpen && (
        <div ref={historyRef} role="region" aria-label="对话历史" className="dsh-modal-scroll" style={{
          ...NINE_SLICE_PANEL, textShadow: 'none', position: 'absolute', right: 24, bottom: '100%', marginBottom: 8, width: 540,
          maxHeight: 232, overflowY: 'auto', padding: 14, zIndex: 25,
        }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
            <strong style={{ color: OFFICE_THEME.borderGold, fontSize: DS.font.section }}>历史回看 ({feed.length > 20 ? `最近 20 / 共 ${feed.length}` : feed.length})</strong>
            <button type="button" className="dsh-px-btn dsh-px-ghost" onClick={() => setHistoryOpen(false)} style={nineSliceButtonStyle(false, false, 'ghost', 'sm')}>收起</button>
          </div>
          {feed.length === 0 ? <p style={{ color: OFFICE_THEME.parchmentSoft }}>暂无对话记录。</p> : feed.slice(-20).map(item => (
            <div key={item.id} style={{ padding: '7px 0', borderBottom: `1px solid ${OFFICE_THEME.borderWood}`, fontSize: DS.font.body, lineHeight: 1.5 }}>
              <span style={{ color: OFFICE_THEME.borderGold, marginRight: 6 }}>[{item.role === 'boss' ? '老板' : '秘书'}]</span>
              <span>{renderText(item.text)}</span>
              {item.handover && <button type="button" className="dsh-px-btn" onClick={() => onOpenHandover(item)} style={{ ...btnPaper, marginLeft: 8, minHeight: 24, padding: '0 8px' }}>公文纸</button>}
            </div>
          ))}
        </div>
      )}

      {isCollapsed ? (
        <div style={{ ...panelBox, minHeight: 54, padding: '8px 12px', alignItems: 'center', gap: 8 }}>
          <div className="dsh-px-slot" style={{ ...NINE_SLICE_SLOT, padding: 0, flexShrink: 0, overflow: 'hidden' }}>
            <img src={portraitSrc} alt={`秘书立绘缩略 (${mood})`} data-mood={mood} width={40} height={40} style={{ display: 'block', imageRendering: 'pixelated' }} />
          </div>
          <div style={{ flex: '0 1 200px', minWidth: 60, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: DS.font.body }}>{stripDialogMarkdown(latestText)}</div>
          <input ref={inputRef} className="dsh-px-input" type="text" aria-label="向秘书发话" placeholder="直接吩咐秘书调度或询问进度…（按 / 快速输入）" value={draft}
            onChange={e => setDraft(e.target.value)} onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) void handleSend() }}
            style={{ ...inputBox, minWidth: 110 }} />
          <button type="button" className="dsh-px-btn" disabled={busy || !draft.trim()} onClick={() => void handleSend()} style={{ ...btnGold, flexShrink: 0 }}>发送</button>
          {latestHandover && <button type="button" className="dsh-px-btn" onClick={() => onOpenHandover(latestHandover)} style={{ ...btnPaper, flexShrink: 0 }}>展开三段式公文纸</button>}
          <button type="button" data-history-toggle="1" className="dsh-px-btn" onClick={() => setHistoryOpen(v => !v)} style={{ ...nineSliceButtonStyle(historyOpen, false, historyOpen ? 'active' : 'wood', 'sm'), flexShrink: 0 }}>历史回看 ({feed.length})</button>
          <button type="button" className="dsh-px-btn" onClick={onExpand} style={{ ...nineSliceButtonStyle(true, false, 'active', 'sm'), flexShrink: 0 }}>展开立绘</button>
        </div>
      ) : (
        <>
          <img src={portraitSrc} alt={`秘书立绘 (${mood})`} data-mood={mood} width={384} height={480}
            style={{ position: 'absolute', left: 24, bottom: 16, width: 384, height: 480, imageRendering: 'pixelated', pointerEvents: 'none', zIndex: 20 }} />
          <div style={{ ...panelBox, minHeight: 224, padding: '16px 22px 16px 424px', flexDirection: 'column', gap: 12 }}>
            {activeRuling ? (
              <>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <span style={{ background: '#9E2F2C', color: OFFICE_THEME.inkCream, border: `1px solid ${OFFICE_THEME.needsDecision}`, padding: '2px 8px', borderRadius: DS.radius.sm, fontSize: DS.font.caption, fontWeight: 700 }}>
                    {ORIGIN_LABELS[activeRuling.kind]}{activeRuling.toolName ? ` · ${activeRuling.toolName}` : ''}
                  </span>
                  <span style={{ background: OFFICE_THEME.woodDark, color: OFFICE_THEME.borderGold, border: `1px solid ${OFFICE_THEME.borderGold}`, padding: '2px 8px', borderRadius: DS.radius.sm, fontSize: DS.font.caption }}>
                    待办 {pendingCount}
                  </span>
                  <strong style={{ fontSize: DS.font.dialog, flex: 1 }}>{activeRuling.question}</strong>
                </div>
                {activeRuling.options.length > 0 && (
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 8 }}>
                    {activeRuling.options.slice(0, 3).map(opt => {
                      const active = effectiveOption === opt.id
                      return (
                        <button key={opt.id} type="button" className="dsh-chip" onClick={() => setSelectedOption(opt.id)} style={{
                          ...NINE_SLICE_SLOT, textAlign: 'left', padding: '8px 12px', cursor: 'pointer', width: '100%', borderRadius: DS.radius.md,
                          background: active ? '#3A2E28' : OFFICE_THEME.bgDeep, color: OFFICE_THEME.inkCream,
                          borderColor: active ? OFFICE_THEME.borderGold : OFFICE_THEME.borderWood,
                        }}>
                          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: DS.font.section, fontWeight: 700 }}>
                            <span>{opt.label}</span>
                            {opt.recommended && <span style={{ color: OFFICE_THEME.borderGold, fontSize: DS.font.caption }}>★ 推荐</span>}
                          </div>
                          <div style={{ fontSize: DS.font.caption, color: OFFICE_THEME.parchmentSoft, marginTop: 3 }}>{opt.consequence}</div>
                        </button>
                      )
                    })}
                  </div>
                )}
                <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                  <input className="dsh-px-input" type="text" aria-label="裁决附言" placeholder="可选：补充裁决附言或修正要求…" value={note} onChange={e => setNote(e.target.value)}
                    style={{ ...inputBox, minWidth: 180 }} />
                  <select aria-label="四分类归因" className="dsh-px-input" value={attribution} onChange={e => setAttribution(e.target.value as FourWayAttribution)}
                    style={{ backgroundColor: OFFICE_THEME.bgDeep, border: `1px solid ${OFFICE_THEME.borderWood}`, borderRadius: DS.radius.md, height: DS.controlH.md, color: OFFICE_THEME.inkCream, padding: '0 10px', fontSize: DS.font.body }}>
                    {ATTRIBUTIONS.map(a => <option key={a.value} value={a.value}>{a.label}</option>)}
                  </select>
                  <label style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: DS.font.caption, cursor: 'pointer', color: OFFICE_THEME.parchment }}>
                    <input type="checkbox" checked={captureAsRule} onChange={e => setCaptureAsRule(e.target.checked)} />
                    <span>沉淀为规则</span>
                  </label>
                </div>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center', justifyContent: 'space-between' }}>
                  <div style={{ display: 'flex', gap: 8 }}>
                    {isNegativeApprovalOption ? (
                      <button type="button" className="dsh-px-btn" disabled={busy} onClick={() => void handleDecide('reject')} style={nineSliceButtonStyle(false, busy, 'danger')}>确认拦截</button>
                    ) : (
                      <button type="button" className="dsh-px-btn" disabled={busy} onClick={() => void handleDecide('approve')} style={nineSliceButtonStyle(false, busy, 'approve')}>批准</button>
                    )}
                    <button type="button" className="dsh-px-btn" disabled={busy} onClick={() => void handleDecide('revise')} style={nineSliceButtonStyle(false, busy, 'warn')}>打回修改</button>
                    {!isNegativeApprovalOption && <button type="button" className="dsh-px-btn" disabled={busy} onClick={() => void handleDecide('reject')} style={nineSliceButtonStyle(false, busy, 'danger')}>否决</button>}
                  </div>
                  <button type="button" data-history-toggle="1" className="dsh-px-btn" onClick={() => setHistoryOpen(v => !v)} style={nineSliceButtonStyle(historyOpen, false, historyOpen ? 'active' : 'wood', 'sm')}>历史回看 ({feed.length})</button>
                </div>
              </>
            ) : (
              <>
                {(secretaryThinking || Boolean(liveStream?.text)) && (
                  <div role="status" aria-label="秘书思考中" style={{
                    ...NINE_SLICE_SLOT, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10,
                    flexWrap: 'wrap', padding: '6px 12px', fontSize: DS.font.body,
                  }}>
                    <span><strong style={{ color: OFFICE_THEME.borderGold }}>你：</strong><span>「{pendingBossText ?? '刚发送指令'}」</span></span>
                    <span style={{ color: OFFICE_THEME.working, fontWeight: 700 }}>
                      {liveStream?.phase === 'streaming' ? '秘书正在回复…'
                        : liveStream?.phase === 'tool' ? toolPhaseLabel(liveStream.toolName)
                        : liveStream?.phase === 'reasoning' ? `秘书正在深度思考 ${'·'.repeat(dots)}`
                        : `秘书正在思考回应 ${'·'.repeat(dots)}`}
                    </span>
                  </div>
                )}
                {!secretaryThinking && !liveStream?.text && repliedBossText && (
                  <div style={{ fontSize: DS.font.caption, color: OFFICE_THEME.borderGold }}>
                    回应「{repliedBossText.length > 44 ? `${repliedBossText.slice(0, 44)}…` : repliedBossText}」：
                  </div>
                )}
                <div style={{ fontSize: DS.font.dialog, lineHeight: 1.6, minHeight: 48, whiteSpace: 'pre-wrap', color: OFFICE_THEME.inkCream }}>
                  {liveStream?.text ? <>{renderText(liveStream.text)}<span aria-hidden="true">▌</span></> : secretaryThinking ? (pendingAck || '收到，正在整理回复…') : renderText(latestText)}
                </div>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginTop: 'auto' }}>
                  <input ref={inputRef} className="dsh-px-input" type="text" aria-label="向秘书发话" placeholder="直接吩咐秘书调度或询问进度…（按 / 快速输入）" value={draft}
                    onChange={e => setDraft(e.target.value)} onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) void handleSend() }}
                    style={{ ...inputBox, minWidth: 220 }} />
                  <button type="button" aria-pressed={deepThink} className="dsh-chip" onClick={() => setDeepThink(v => !v)}
                    style={{ ...chipButtonStyle(deepThink), height: DS.controlH.md, padding: '0 12px', fontSize: DS.font.body }}>
                    {deepThink ? '深度思考 ✓' : '深度思考'}
                  </button>
                  <button type="button" className="dsh-px-btn" disabled={busy || !draft.trim()} onClick={() => void handleSend()} style={btnGold}>发送</button>
                  {latestHandover && <button type="button" className="dsh-px-btn" onClick={() => onOpenHandover(latestHandover)} style={btnPaper}>展开三段式公文纸</button>}
                  <button type="button" data-history-toggle="1" className="dsh-px-btn" onClick={() => setHistoryOpen(v => !v)} style={nineSliceButtonStyle(historyOpen, false, historyOpen ? 'active' : 'wood', 'sm')}>历史回看 ({feed.length})</button>
                  {onCollapse && <button type="button" className="dsh-px-btn dsh-px-ghost" onClick={onCollapse} style={nineSliceButtonStyle(false, false, 'ghost', 'sm')}>收起巡视</button>}
                </div>
              </>
            )}
            {error && <div style={{ color: OFFICE_THEME.needsDecision, fontSize: DS.font.caption }}>{error}</div>}
          </div>
        </>
      )}
    </div>
  )
}
