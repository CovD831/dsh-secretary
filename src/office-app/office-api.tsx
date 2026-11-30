/** 独立像素办公室前端共用同源 API 调用器、SSE 实时流订阅器与 46 色冻结色板器物模态框壳。 */
import { type CSSProperties, type ReactNode, useEffect } from 'react'
import type { Api, ApiRequest, ApiResponse } from '../app/api.ts'
import { UI_SKIN_URLS } from './diorama-catalog.ts'

export const OFFICE_THEME = {
  bgDeep: '#201A18',
  bgPanel: '#302722',
  borderWood: '#4A3C34',
  borderGold: '#C9A46A',
  inkCream: '#E8DCCB',
  parchment: '#D9C4A8',
  parchmentSoft: '#BFA48C',
  inkDark: '#1A1412',
  woodDark: '#4A3428',
  woodMid: '#6B4A32',
  woodWarm: '#8A6242',
  outline: '#1A1412',
  working: '#2FA8E0',
  stuck: '#F2A93B',
  needsDecision: '#E8544E',
  done: '#3FCB6B',
} as const

export async function officeCall<K extends keyof Api>(
  route: K,
  ...request: {} extends ApiRequest<K> ? [request?: ApiRequest<K>] : [request: ApiRequest<K>]
): Promise<ApiResponse<K>> {
  const [method, pattern] = route.split(' ') as [string, string]
  const values = (request[0] ?? {}) as Record<string, unknown> & { query?: Record<string, unknown>; body?: unknown }
  const path = pattern.replace(/:(\w+)/g, (_m, name: string) => encodeURIComponent(String(values[name])))
  const query = Object.entries(values.query ?? {})
    .filter(([, v]) => v !== undefined && v !== '')
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
    .join('&')
  const url = `/orchestrator/api/${query ? `${path}?${query}` : path}`
  const headers: Record<string, string> = { 'x-orchestrator-request': '1' }
  const init: RequestInit = { method, headers }
  if (values.body !== undefined) {
    headers['content-type'] = 'application/json'
    init.body = JSON.stringify(values.body)
  }
  const res = await fetch(url, init)
  const text = await res.text()
  const data = text ? (JSON.parse(text) as Record<string, unknown>) : {}
  if (!res.ok) {
    throw new Error(typeof data['error'] === 'string' ? data['error'] : `HTTP ${res.status}`)
  }
  return data as ApiResponse<K>
}

export interface OfficeRealtimeMessage {
  readonly event: string
  readonly data: Record<string, unknown>
}

export function subscribeOfficeStream(onMessage: (msg: OfficeRealtimeMessage) => void, onError?: () => void): () => void {
  if (typeof EventSource === 'undefined') return () => {}
  const es = new EventSource('/orchestrator/api/events/stream')
  const forward = (event: string) => (ev: MessageEvent) => {
    try { onMessage({ event, data: JSON.parse(String(ev.data)) as Record<string, unknown> }) } catch { /* ignore malformed frame */ }
  }
  for (const name of ['ready', 'spine', 'ruling.queued', 'ruling.decided', 'domain', 'message', 'subagent', 'secretary.stream']) {
    es.addEventListener(name, forward(name) as EventListener)
  }
  es.onerror = () => { onError?.() }
  return () => { es.close() }
}

const BODY_STYLE: Record<'walnut' | 'parchment' | 'cork', CSSProperties> = {
  walnut: { background: OFFICE_THEME.bgPanel, color: OFFICE_THEME.inkCream },
  parchment: { background: OFFICE_THEME.parchment, color: OFFICE_THEME.inkDark, border: `2px solid ${OFFICE_THEME.woodMid}` },
  cork: { background: '#7C5A3E', color: OFFICE_THEME.inkCream, border: `2px solid ${OFFICE_THEME.woodDark}` },
}

const MODAL_ICON: Record<'walnut' | 'parchment' | 'cork', string> = {
  walnut: UI_SKIN_URLS.gear,
  parchment: UI_SKIN_URLS.checklist,
  cork: UI_SKIN_URLS.chart,
}

export function DiegeticModal({
  open, title, subtitle, variant = 'walnut', width = 880, onClose, children,
}: {
  open: boolean; title: string; subtitle?: string; variant?: 'walnut' | 'parchment' | 'cork'; width?: number; onClose: () => void; children: ReactNode
}) {
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose])
  if (!open) return null
  return (
    <div role="dialog" aria-label={title} onClick={onClose} style={{
      position: 'fixed', inset: 0, zIndex: 40, background: 'rgba(26, 20, 18, 0.76)',
      display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 20,
    }}>
      <div onClick={e => e.stopPropagation()} style={{
        backgroundColor: OFFICE_THEME.bgPanel, border: `2px solid ${OFFICE_THEME.outline}`, borderRadius: 10,
        boxShadow: `inset 0 0 0 1px #5A463A, 0 12px 32px rgba(26, 20, 18, 0.55)`,
        color: OFFICE_THEME.inkCream, boxSizing: 'border-box',
        width: '100%', maxWidth: width, maxHeight: '88vh',
        display: 'flex', flexDirection: 'column', overflow: 'hidden',
        fontFamily: "'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', system-ui, -apple-system, sans-serif",
      }}>
        <div style={{
          display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '14px 20px',
          borderBottom: `1px solid ${OFFICE_THEME.borderGold}`, background: OFFICE_THEME.bgDeep, gap: 12,
        }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
            <img src={MODAL_ICON[variant]} alt="" width={20} height={20} style={{ display: 'block', imageRendering: 'pixelated', flexShrink: 0 }} />
            <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, flexWrap: 'wrap' }}>
              <strong style={{ fontSize: 17, fontWeight: 700, letterSpacing: -0.2, color: OFFICE_THEME.inkCream }}>{title}</strong>
              {subtitle && <span style={{ fontSize: 12, color: OFFICE_THEME.parchmentSoft }}>{subtitle}</span>}
            </div>
          </div>
          <button type="button" className="dsh-px-btn dsh-px-ghost" aria-label="关闭器物面板" onClick={onClose} style={{
            background: '#2C211B', color: OFFICE_THEME.parchment,
            border: `1px solid ${OFFICE_THEME.borderWood}`, borderRadius: 6,
            height: 28, padding: '0 10px', cursor: 'pointer', fontSize: 12, fontWeight: 500, whiteSpace: 'nowrap',
          }}>收起 · ESC</button>
        </div>
        <div className="dsh-modal-scroll" style={{ ...BODY_STYLE[variant], padding: '18px 20px', overflowY: 'auto', flex: 1, fontSize: 13, lineHeight: 1.5 }}>{children}</div>
      </div>
    </div>
  )
}
