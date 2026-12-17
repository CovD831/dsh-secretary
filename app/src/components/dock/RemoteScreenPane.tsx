/** L1 只读远程看屏与 Agent 浏览器快照面板（显式触发、顺序抓拍、自动释放 ObjectURL）。 */
import { Camera, Maximize2, Monitor, Pause, Play, RefreshCw, ShieldAlert, X } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { api, type ScreenBrowserCheck, type ScreenStatus } from '../../lib/api'
import '../../styles/studio.css'

type ScreenSubTab = 'desktop' | 'checks'
const MACOS_GUIDE = '请在 macOS「系统设置 → 隐私与安全性 → 屏幕录制」中允许运行本服务的终端或 Node 应用，然后点击重试。'
const formatTime = (iso: string) => { const d = new Date(iso); return Number.isNaN(d.getTime()) ? iso : d.toLocaleTimeString('zh-CN', { hour12: false }) }

function useRevokedBlobUrl() {
  const [url, setUrl] = useState<string | null>(null)
  const ref = useRef<string | null>(null)
  const replace = useCallback((next: string | null) => {
    if (ref.current) URL.revokeObjectURL(ref.current)
    ref.current = next; setUrl(next)
  }, [])
  useEffect(() => () => { if (ref.current) { URL.revokeObjectURL(ref.current); ref.current = null } }, [])
  return [url, replace] as const
}

function ScreenEmpty({ kind, title, sub }: { readonly kind: 'desktop' | 'checks'; readonly title: string; readonly sub: string }) {
  return (
    <div className="screen-empty">
      {kind === 'desktop' ? <Monitor size={20} className="muted" /> : <Camera size={20} className="muted" />}
      <p className="screen-empty-title">{title}</p>
      <p className="screen-empty-sub">{sub}</p>
    </div>
  )
}

export function RemoteScreenPane({ onToast }: { readonly onToast: (msg: string) => void }) {
  const [subTab, setSubTab] = useState<ScreenSubTab>('desktop')
  const [status, setStatus] = useState<ScreenStatus | null>(null)
  const [statusLoading, setStatusLoading] = useState(false)
  const [live, setLive] = useState(false)
  const [fpsMs, setFpsMs] = useState<1000 | 2000>(1000)
  const [capturing, setCapturing] = useState(false)
  const [frameUrl, replaceFrameUrl] = useRevokedBlobUrl()
  const [frameMeta, setFrameMeta] = useState<{ at: string; ms: number | null }>({ at: '', ms: null })
  const [frameErr, setFrameErr] = useState<{ code: string; message: string } | null>(null)
  const [selectedFile, setSelectedFile] = useState('')
  const [checkImgUrl, replaceCheckUrl] = useRevokedBlobUrl()
  const [checkErr, setCheckErr] = useState('')
  const [fullscreen, setFullscreen] = useState(false)
  const mountedRef = useRef(true), inFlightRef = useRef(false)
  useEffect(() => () => { mountedRef.current = false }, [])

  const loadStatus = useCallback(async () => {
    setStatusLoading(true)
    try {
      const s = await api.getScreenStatus()
      if (!mountedRef.current) return
      setStatus(s)
      setSelectedFile(prev => (s.browserChecks.some(c => c.file === prev) ? prev : (s.browserChecks[0]?.file ?? '')))
    } catch (e) { if (mountedRef.current) onToast(e instanceof Error ? e.message : String(e)) }
    finally { if (mountedRef.current) setStatusLoading(false) }
  }, [onToast])
  useEffect(() => { void loadStatus() }, [loadStatus])
  useEffect(() => {
    const onVis = () => { if (document.visibilityState !== 'visible') setLive(false) }
    document.addEventListener('visibilitychange', onVis)
    return () => document.removeEventListener('visibilitychange', onVis)
  }, [])
  useEffect(() => {
    if (!fullscreen) return
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setFullscreen(false) }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [fullscreen])

  const captureOnce = useCallback(async (): Promise<boolean> => {
    if (inFlightRef.current) return true
    inFlightRef.current = true; setCapturing(true); const t0 = performance.now()
    try {
      const res = await api.fetchScreenFrame(1280)
      if (!mountedRef.current) return false
      if (res.ok) {
        const nextUrl = URL.createObjectURL(res.blob)
        if (!mountedRef.current) { URL.revokeObjectURL(nextUrl); return false }
        replaceFrameUrl(nextUrl)
        setFrameMeta({ at: res.capturedAt, ms: Math.round(performance.now() - t0) })
        setFrameErr(null); return true
      }
      setFrameErr({ code: res.code, message: res.message }); setLive(false); return false
    } catch (e) {
      if (mountedRef.current) { setFrameErr({ code: 'network_error', message: e instanceof Error ? e.message : String(e) }); setLive(false) }
      return false
    } finally { if (mountedRef.current) { inFlightRef.current = false; setCapturing(false) } }
  }, [replaceFrameUrl])

  useEffect(() => {
    if (!live || subTab !== 'desktop') return
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') { setLive(false); return }
    let cancelled = false; let timerId: number | undefined
    const loop = async () => {
      const ok = await captureOnce()
      if (!cancelled && ok) timerId = window.setTimeout(() => { void loop() }, fpsMs)
    }
    void loop()
    return () => { cancelled = true; if (timerId !== undefined) window.clearTimeout(timerId) }
  }, [live, subTab, fpsMs, captureOnce])

  const checks: readonly ScreenBrowserCheck[] = status?.browserChecks ?? []
  const selectedCheck = checks.find(c => c.file === selectedFile) ?? checks[0]

  useEffect(() => {
    if (subTab !== 'checks' || !selectedCheck) { replaceCheckUrl(null); setCheckErr(''); return }
    let cancelled = false; setCheckErr('')
    void api.fetchAssetBlob(selectedCheck.url)
      .then(blob => {
        const nextUrl = URL.createObjectURL(blob)
        if (cancelled || !mountedRef.current) { URL.revokeObjectURL(nextUrl); return }
        replaceCheckUrl(nextUrl)
      })
      .catch(e => { if (!cancelled && mountedRef.current) { replaceCheckUrl(null); setCheckErr(e instanceof Error ? e.message : String(e)) } })
    return () => { cancelled = true }
  }, [subTab, selectedCheck?.url, replaceCheckUrl])

  const activeModalUrl = subTab === 'desktop' ? frameUrl : checkImgUrl
  const fullscreenBtn = activeModalUrl ? <button type="button" className="btn btn-ghost btn-xs" onClick={() => setFullscreen(true)} title="全屏放大"><Maximize2 size={12} /> 全屏放大</button> : null

  return (
    <section className="screen-pane" aria-label="远程屏幕与浏览器快照">
      <div className="dock-subpills screen-subpills" role="tablist" aria-label="看屏模式切换">
        <button type="button" role="tab" aria-selected={subTab === 'desktop'} className={`dock-subpill${subTab === 'desktop' ? ' is-active' : ''}`} onClick={() => setSubTab('desktop')}>本机桌面 (只读)</button>
        <button type="button" role="tab" aria-selected={subTab === 'checks'} className={`dock-subpill${subTab === 'checks' ? ' is-active' : ''}`} onClick={() => { setLive(false); setSubTab('checks') }}>Agent 浏览器快照 ({checks.length})</button>
      </div>
      {subTab === 'desktop' ? (
        <>
          <div className="screen-toolbar">
            <div className="topbar-group">
              <button type="button" className={`btn btn-xs ${live ? 'btn-brass' : 'btn-primary'}`} onClick={() => setLive(v => !v)}>{live ? <><Pause size={12} /> 暂停</> : <><Play size={12} /> 开始看屏</>}</button>
              <button type="button" className="btn btn-xs" onClick={() => void captureOnce()} disabled={capturing} title="抓拍当前一帧"><Camera size={12} /> {frameUrl ? '单次刷新' : '单次抓拍'}</button>
              <select className="select select-sm screen-fps-select" aria-label="抓拍频率" value={String(fpsMs)} onChange={e => setFpsMs(e.target.value === '2000' ? 2000 : 1000)}>
                <option value="1000">1 fps</option><option value="2000">0.5 fps</option>
              </select>
            </div>
            {fullscreenBtn}
          </div>
          {frameErr && (
            <div className="banner-info screen-banner" role="alert">
              <div className="screen-banner-text"><ShieldAlert size={14} /><span>{frameErr.message || (frameErr.code === 'permission_required' ? MACOS_GUIDE : '暂时无法抓拍桌面画面')}</span></div>
              <div className="topbar-group">
                <button type="button" className="btn btn-xs" onClick={() => void captureOnce()}>重试</button>
                <button type="button" className="btn btn-ghost btn-xs" onClick={() => { setLive(false); setSubTab('checks') }}>查看 Agent 浏览器快照</button>
              </div>
            </div>
          )}
          <div className="screen-viewport">
            {frameUrl ? <img src={frameUrl} alt="本机桌面只读画面" className="screen-img" />
              : <ScreenEmpty kind="desktop" title="只读看屏默认待机（隐私保护）" sub="仅在你点击「开始看屏」或「单次抓拍」后才抓取画面，切离标签页自动暂停。" />}
          </div>
          {frameUrl && <div className="screen-meta mono tabular"><span>{live ? '实时轮询中' : '已暂停'} · {formatTime(frameMeta.at)}</span><span>{frameMeta.ms !== null ? `${frameMeta.ms} ms` : ''}</span></div>}
        </>
      ) : (
        <>
          <div className="screen-toolbar">
            <span className="muted screen-check-hint">共 {checks.length} 张 browser-check 截图</span>
            <div className="topbar-group">
              <button type="button" className="btn btn-ghost btn-xs" onClick={() => void loadStatus()} disabled={statusLoading}><RefreshCw size={12} /> 刷新列表</button>
              {fullscreenBtn}
            </div>
          </div>
          <div className="screen-viewport">
            {checkImgUrl ? <img src={checkImgUrl} alt={selectedCheck?.file || 'Agent 浏览器快照'} className="screen-img" />
              : <ScreenEmpty kind="checks" title={checkErr ? '快照加载失败' : '暂无浏览器快照'} sub={checkErr || '当 Agent 执行 browser-check 验收时，最新截图会集中展示在此处。'} />}
          </div>
          {checks.length > 0 && (
            <div className="screen-check-list" role="list" aria-label="最近浏览器快照">
              {checks.map(c => (
                <button key={c.file} type="button" role="listitem" className={`screen-check-row${selectedCheck?.file === c.file ? ' is-active' : ''}`} onClick={() => setSelectedFile(c.file)}>
                  <span className="mono screen-check-name">{c.file}</span><span className="muted mono tabular">{formatTime(c.updatedAt)}</span>
                </button>
              ))}
            </div>
          )}
        </>
      )}
      {fullscreen && activeModalUrl && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="屏幕放大查看" onClick={e => { if (e.target === e.currentTarget) setFullscreen(false) }}>
          <div className="modal-card is-wide">
            <div className="modal-head">
              <strong className="stage-pane-title">{subTab === 'desktop' ? '本机桌面 (只读)' : (selectedCheck?.file ?? '浏览器快照')}</strong>
              <button type="button" className="btn btn-sm btn-ghost" onClick={() => setFullscreen(false)} aria-label="关闭放大视图"><X size={14} /> 关闭</button>
            </div>
            <div className="screen-modal-stage"><img src={activeModalUrl} alt="屏幕放大预览" className="screen-modal-img" /></div>
          </div>
        </div>
      )}
    </section>
  )
}
