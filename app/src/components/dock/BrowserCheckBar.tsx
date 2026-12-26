/** 工位变更审阅页顶部「网页验真」条：一键无头检查 localhost 预览、查看截图/报错并回发工位修复。 */
import { Camera, ChevronDown, ChevronRight, Globe, Play, Send, X } from 'lucide-react'
import { useEffect, useState } from 'react'
import { api } from '../../lib/api'
import { govApi } from '../../lib/api-gov'
import { formatBrowserCheckFeedback } from '../../lib/context-telemetry'
import { resolveApiUrl } from '../../lib/fleet-store'
import type { BrowserCheckResponse, ThreadRecord } from '../../types'

const STORAGE_KEY = 'dsh.browserCheck.urls'
const DEFAULT_URL = 'http://127.0.0.1:5173'

function readSavedUrl(wsId?: string): string {
  try {
    const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}') as Record<string, unknown>
    const key = wsId || '__default__'
    return typeof parsed[key] === 'string' && parsed[key] ? String(parsed[key]) : DEFAULT_URL
  } catch { return DEFAULT_URL }
}

function saveUrl(wsId: string | undefined, url: string): void {
  try {
    const cur = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}') as Record<string, string>
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...cur, [wsId || '__default__']: url }))
  } catch { /* ignore */ }
}

const STATUS_BADGE = {
  pass: { cls: 'pill-sage', label: '验真通过' },
  fail: { cls: 'pill-rust', label: '发现问题' },
  unmeasured: { cls: 'pill-brass', label: '未测通' },
} as const

export function BrowserCheckBar(props: {
  readonly thread: ThreadRecord
  readonly onOpenChat: () => void
  readonly onThreadUpdated: () => void
  readonly onToast: (msg: string) => void
}) {
  const [expanded, setExpanded] = useState(false)
  const [url, setUrl] = useState(() => readSavedUrl(props.thread.workspaceId))
  const [viewportKey, setViewportKey] = useState<'desktop' | 'mobile'>('desktop')
  const [highlightInput, setHighlightInput] = useState('')
  const [annotateEnabled, setAnnotateEnabled] = useState(true)
  const [running, setRunning] = useState(false)
  const [sending, setSending] = useState(false)
  const [resp, setResp] = useState<BrowserCheckResponse | null>(null)
  const [lightboxOpen, setLightboxOpen] = useState(false)

  useEffect(() => {
    setUrl(readSavedUrl(props.thread.workspaceId))
    setResp(null)
    setLightboxOpen(false)
  }, [props.thread.id, props.thread.workspaceId])

  useEffect(() => {
    if (!lightboxOpen) return
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setLightboxOpen(false) }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [lightboxOpen])

  const runCheck = async () => {
    const cleanUrl = url.trim()
    if (!cleanUrl || running) return
    saveUrl(props.thread.workspaceId, cleanUrl)
    setRunning(true)
    try {
      const viewport = viewportKey === 'mobile' ? { width: 390, height: 844 } : { width: 1280, height: 800 }
      const highlights = highlightInput
        .split(/[,，]/)
        .map(s => s.trim())
        .filter(Boolean)
        .slice(0, 8)
        .map(selector => ({ selector }))
      const out = await govApi.runBrowserCheck({
        url: cleanUrl,
        viewport,
        captureScreenshot: true,
        assertions: [{ kind: 'no_horizontal_overflow' }],
        ...(props.thread.workspaceId ? { workspaceId: props.thread.workspaceId } : {}),
        annotate: annotateEnabled
          ? { enabled: true, env: 'local', title: (props.thread.title || '本地预览验真').slice(0, 80), ...(highlights.length ? { highlights } : {}) }
          : false,
      })
      setResp(out)
      setExpanded(true)
    } catch (e) {
      props.onToast(e instanceof Error ? e.message : String(e))
    } finally {
      setRunning(false)
    }
  }

  const sendFix = async () => {
    if (!resp || sending) return
    setSending(true)
    try {
      await api.sendThreadMessage(props.thread.id, {
        text: formatBrowserCheckFeedback(resp),
        delivery: 'auto',
      })
      props.onThreadUpdated()
      props.onToast('已将网页验真结果发回当前工位')
      props.onOpenChat()
    } catch (e) {
      props.onToast(e instanceof Error ? e.message : String(e))
    } finally {
      setSending(false)
    }
  }

  const r = resp?.result
  const badge = r ? STATUS_BADGE[r.status] : null
  const shotSrc = resp?.screenshotUrl ? resolveApiUrl(resp.screenshotUrl) : ''
  const failedAsserts = r ? r.assertionResults.filter(a => !a.passed) : []
  const hasProblems = Boolean(
    r && (r.status !== 'pass' || r.consoleErrors.length > 0 || r.pageErrors.length > 0 || r.failedRequests.length > 0 || failedAsserts.length > 0),
  )

  return (
    <section className="browser-check-bar" data-testid="browser-check-bar" aria-label="网页验真">
      <div className="browser-check-head">
        <div className="topbar-group">
          <Globe size={13} />
          <strong>网页验真</strong>
          <span className="pill mono">{url}</span>
          {badge && r && (
            <span className={`pill ${badge.cls} tabular`}>
              {badge.label}{r.httpStatus ? ` · HTTP ${r.httpStatus}` : ''} · {r.durationMs}ms
            </span>
          )}
        </div>
        <div className="topbar-group">
          <button type="button" className="btn btn-ghost btn-xs" onClick={() => setExpanded(v => !v)} aria-expanded={expanded}>
            {expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />} {expanded ? '收起' : '配置地址'}
          </button>
          <button
            type="button"
            className="btn btn-primary btn-xs"
            data-testid="browser-check-run"
            disabled={running || !url.trim()}
            onClick={() => void runCheck()}
          >
            <Play size={11} /> {running ? '验真中…' : '立即验真'}
          </button>
        </div>
      </div>

      {(expanded || r) && (
        <div className="browser-check-body">
          <div className="browser-check-controls">
            <input
              className="input input-sm mono"
              aria-label="本地预览地址"
              value={url}
              onChange={e => setUrl(e.target.value)}
              placeholder="http://127.0.0.1:5173"
            />
            <select
              className="select select-sm"
              aria-label="验真视口尺寸"
              value={viewportKey}
              onChange={e => setViewportKey(e.target.value === 'mobile' ? 'mobile' : 'desktop')}
            >
              <option value="desktop">桌面 1280×800</option>
              <option value="mobile">移动 390×844</option>
            </select>
          </div>
          <div className="browser-check-annotate-row">
            <input
              className="input input-sm mono"
              aria-label="红框标注选择器"
              value={highlightInput}
              onChange={e => setHighlightInput(e.target.value)}
              placeholder="红框选择器（可选，逗号分隔，如 #app, .btn-primary）"
            />
            <label className="check-label">
              <input type="checkbox" checked={annotateEnabled} onChange={e => setAnnotateEnabled(e.target.checked)} />
              <span>红框图证</span>
            </label>
          </div>

          {r && (
            <div className="browser-check-result" data-testid="browser-check-result">
              {shotSrc && (
                <button type="button" className="browser-check-shot-btn" onClick={() => setLightboxOpen(true)} title="点击放大查看截图">
                  <img className="browser-check-shot" src={shotSrc} alt="网页验真截图" />
                  <span className="pill"><Camera size={10} /> 查看截图</span>
                </button>
              )}
              <div className="browser-check-summary">
                {r.evidenceMeta && (
                  <div className="muted mono browser-check-meta">
                    环境 {r.evidenceMeta.env}{r.evidenceMeta.sha ? ` · SHA ${r.evidenceMeta.sha}` : ''}{r.annotatedBoxes?.length ? ` · 红框 ${r.annotatedBoxes.length} 处` : ''}
                  </div>
                )}
                {r.reason && <div className="browser-check-reason">{r.reason}</div>}
                {failedAsserts.map((a, i) => (
                  <div key={i} className="browser-check-err-line mono">[{a.assertion.kind}] {a.detail}</div>
                ))}
                {r.pageErrors.slice(0, 4).map((e, i) => (
                  <div key={`pe-${i}`} className="browser-check-err-line mono">pageerror: {e}</div>
                ))}
                {r.consoleErrors.slice(0, 4).map((e, i) => (
                  <div key={`ce-${i}`} className="browser-check-err-line mono">console.error: {e}</div>
                ))}
                {r.failedRequests.slice(0, 4).map((req, i) => (
                  <div key={`fr-${i}`} className="browser-check-err-line mono">HTTP {req.status} · {req.url}</div>
                ))}
                {!r.reason && !hasProblems && (
                  <div className="muted">页面加载正常，无水平溢出、控制台报错或失败请求。</div>
                )}
                <div className="topbar-group">
                  <button
                    type="button"
                    className={`btn btn-xs${hasProblems ? ' btn-primary' : ''}`}
                    data-testid="browser-check-send-fix"
                    disabled={sending}
                    onClick={() => void sendFix()}
                  >
                    <Send size={11} /> {sending ? '发回中…' : (hasProblems ? '带报错回发工位修复' : '回传验真结果给工位')}
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {lightboxOpen && shotSrc && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="网页验真截图大图" onClick={() => setLightboxOpen(false)}>
          <div className="modal-card browser-check-lightbox" onClick={e => e.stopPropagation()}>
            <div className="modal-head">
              <strong className="mono">{r?.url}</strong>
              <button type="button" className="btn btn-ghost btn-xs" aria-label="关闭截图" onClick={() => setLightboxOpen(false)}><X size={14} /></button>
            </div>
            <div className="modal-body">
              <img className="browser-check-shot-full" src={shotSrc} alt="网页验真完整截图" />
            </div>
          </div>
        </div>
      )}
    </section>
  )
}
