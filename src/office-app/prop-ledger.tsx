/** 前台《门禁规章册》器物面板：展示判据准入印章、阶段战绩、安全升阶控制与只读 LEDGER.md 卷轴。 */
import { type CSSProperties, useCallback, useEffect, useState } from 'react'
import type { DiscoveredDepositRecord, Stage } from '../judgement/index.ts'
import type { DepositProjectionItem, DepositsProjectionView } from '../projection/types.ts'
import { DiegeticModal, OFFICE_THEME, officeCall } from './office-api.tsx'
import { DIEGETIC_PARCHMENT_CARD, DS, PIXEL_MONO_FONT, nineSliceButtonStyle, statusBannerStyle } from './ui-skin.tsx'

const STAGES: readonly Stage[] = ['shadow', 'observe', 'enforce', 'retired']

interface MergedRule {
  readonly id: string; readonly kind?: string; readonly point?: string; readonly signal?: string
  readonly stage: Stage; readonly enforce: boolean; readonly admitted: boolean; readonly status?: string
  readonly casesCount: number; readonly stats: DepositProjectionItem['stats']; readonly error?: string
}

function mergeRules(proj: readonly DepositProjectionItem[], records: readonly DiscoveredDepositRecord[]): MergedRule[] {
  const map = new Map<string, MergedRule>()
  const empty = { triggers: 0, allow: 0, deny: 0, unmeasured: 0 }
  for (const p of proj) {
    map.set(p.id, {
      id: p.id, kind: p.kind, point: p.point, stage: p.stage ?? 'shadow', enforce: p.kind !== 'counter-rule' && p.enforce !== false,
      admitted: p.admitted, casesCount: p.casesCount, stats: p.stats,
      ...(p.violations?.length ? { error: p.violations.map(v => v.reason).join('; ') } : {}),
    })
  }
  for (const r of records) {
    const prev = map.get(r.id), kind = r.kind ?? prev?.kind
    const canEnforce = r.manifest
      ? r.manifest.kind !== 'counter-rule' && r.manifest.enforce !== false
      : (prev?.enforce ?? (kind !== 'counter-rule' && (r.stage !== 'enforce' || r.enforce)))
    map.set(r.id, {
      id: r.id, kind, point: r.point ?? prev?.point, signal: r.signal,
      stage: r.stage, enforce: canEnforce, admitted: r.status !== 'rejected' && r.status !== 'failed-cases',
      status: r.status, casesCount: r.casesCount, stats: prev?.stats ?? empty,
      ...(r.error ?? prev?.error ? { error: r.error ?? prev?.error } : {}),
    })
  }
  return [...map.values()]
}

const cardStyle: CSSProperties = { ...DIEGETIC_PARCHMENT_CARD, marginBottom: 10, display: 'grid', gap: 8 }
const stampStyle = (active: boolean, disabled = false): CSSProperties => nineSliceButtonStyle(active, disabled, active ? 'gold' : 'wood', 'sm')

export function PropLedger({ open, onClose, onChanged }: { open: boolean; onClose: () => void; onChanged?: () => void }) {
  const [data, setData] = useState<{ proj: DepositsProjectionView; records: readonly DiscoveredDepositRecord[]; markdown: string } | null>(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busyId, setBusyId] = useState('')
  const [ledgerOpen, setLedgerOpen] = useState(false)

  const load = useCallback(async () => {
    try {
      const [proj, ledger] = await Promise.all([officeCall('GET projection/deposits'), officeCall('GET deposits/ledger')])
      setData({ proj, records: ledger.records, markdown: ledger.markdown }); setError('')
    } catch (err) { setError(err instanceof Error ? err.message : String(err)) }
  }, [])

  useEffect(() => { if (open) void load() }, [open, load])

  const changeStage = async (id: string, toStage: Stage) => {
    setBusyId(id); setNotice('')
    try {
      const res = await officeCall('POST deposits/:id/stage', { id, body: { toStage } })
      setNotice(res.ok ? `已将 ${id} 盖章切换至 ${toStage}` : res.reason)
      if (res.ok) { await load(); onChanged?.() }
    } catch (err) { setNotice(err instanceof Error ? err.message : String(err)) } finally { setBusyId('') }
  }

  const items = data ? mergeRules(data.proj.items, data.records) : []

  return (
    <DiegeticModal open={open} title="门禁规章册" subtitle="前台 · 注册表真源与三态判据战绩" variant="parchment" onClose={onClose}>
      {error && <p style={{ ...statusBannerStyle('error', 'light'), margin: '0 0 10px' }}>加载失败：{error}</p>}
      {notice && <p style={{ ...statusBannerStyle('info', 'light'), margin: '0 0 12px' }}>{notice}</p>}
      {!data ? <p style={{ fontSize: DS.font.body }}>翻阅规章册中…</p> : <>
        <div style={{ ...DIEGETIC_PARCHMENT_CARD, backgroundColor: OFFICE_THEME.parchment, display: 'flex', flexWrap: 'wrap', gap: 14, marginBottom: 14, fontSize: DS.font.body }}>
          <span>总规章：<strong>{Math.max(data.proj.total, items.length)}</strong></span>
          <span>已准入：<strong>{data.proj.admittedCount || items.filter(i => i.admitted).length}</strong></span>
          <span>总触发：<strong>{data.proj.totalTriggers}</strong></span>
          <span>放行 allow：<strong>{data.proj.allowCount}</strong></span>
          <span>拦截 deny：<strong>{data.proj.denyCount}</strong></span>
          <span>不可测 unmeasured：<strong>{data.proj.unmeasuredCount}</strong></span>
        </div>
        {items.length === 0 ? <p style={{ color: '#5A463A', fontSize: DS.font.body }}>暂无已注册规章。</p> : items.map(item => {
          const d5Locked = item.kind === 'counter-rule' || !item.enforce
          return (
            <div key={item.id} style={cardStyle}>
              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
                <strong style={{ fontSize: DS.font.section }}>{item.id}</strong>
                <span style={{ fontSize: DS.font.caption, padding: '2px 8px', borderRadius: DS.radius.sm, background: item.admitted ? '#4A6A50' : '#9E2F2C', color: OFFICE_THEME.inkCream }}>
                  {item.admitted ? '已准入' : '未准入'}
                </span>
                <span style={{ fontSize: DS.font.caption, padding: '2px 8px', borderRadius: DS.radius.sm, background: OFFICE_THEME.parchment, color: OFFICE_THEME.inkDark, border: `1px solid ${OFFICE_THEME.woodMid}` }}>
                  阶段：{item.stage}
                </span>
                {item.kind && <span style={{ fontSize: DS.font.caption, color: '#5A463A' }}>{item.kind}</span>}
                {d5Locked && <span style={{ fontSize: DS.font.caption, color: '#9E2F2C', fontWeight: 700 }}>D5 宪法禁升强制</span>}
              </div>
              <div style={{ fontSize: DS.font.caption, color: '#3A2E28' }}>
                挂载点：<code style={{ fontFamily: PIXEL_MONO_FONT }}>{item.point ?? item.signal ?? '未指定'}</code> · 夹具 {item.casesCount} · triggers {item.stats.triggers} / allow {item.stats.allow} / deny {item.stats.deny} / unmeasured {item.stats.unmeasured}
              </div>
              {item.error && <p style={{ color: '#9E2F2C', fontSize: DS.font.caption, margin: 0 }}>{item.error}</p>}
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                {STAGES.map(stage => {
                  const locked = d5Locked && stage === 'enforce'
                  const disabled = busyId === item.id || item.stage === stage || locked
                  return (
                    <button key={stage} type="button" className="dsh-px-btn" disabled={disabled} style={stampStyle(item.stage === stage, disabled)}
                      title={locked ? 'D5 宪法禁升强制' : `切换至 ${stage}`} onClick={() => { void changeStage(item.id, stage) }}>{stage}</button>
                  )
                })}
              </div>
            </div>
          )
        })}
        <div style={{ marginTop: 14 }}>
          <button type="button" className="dsh-px-btn" style={stampStyle(ledgerOpen)} onClick={() => setLedgerOpen(v => !v)}>
            {ledgerOpen ? '收起 LEDGER.md 原文卷轴' : '展开 LEDGER.md 原文卷轴'}
          </button>
          {ledgerOpen && <pre style={{ ...DIEGETIC_PARCHMENT_CARD, marginTop: 10, fontFamily: PIXEL_MONO_FONT, fontSize: DS.font.mono, overflowX: 'auto', whiteSpace: 'pre-wrap' }}>{data.markdown}</pre>}
        </div>
      </>}
    </DiegeticModal>
  )
}
