import { Maximize2, X } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import '../../styles/studio.css'
import type { RulingItem, ThreadRecord } from '../../types.ts'
import { HarnessIcon } from '../HarnessIcon.tsx'
import { DioramaEngine } from './engine.ts'
import type { DioramaBackdrop, HitBox } from './plans.ts'
import { projectThreadsToStudio } from './project-threads.ts'

export interface PixelStudioPaneProps {
  readonly theme: 'light' | 'dark'
  readonly threads: readonly ThreadRecord[]
  readonly rulings: readonly RulingItem[]
  readonly secBusy: boolean
  readonly focusBadgeCount: number
  readonly dreamerRunning?: boolean
  readonly onOpenThread: (id: string) => void
  readonly onOpenFocus: () => void
  readonly onClose: () => void
}

const STATUS_LABEL: Readonly<Record<string, string>> = {
  needsDecision: '待处理', working: '运行中', reviewing: '审阅中', done: '待审变更', idle: '空闲',
}

function StudioHoverBar({ hit }: { readonly hit: HitBox | null }) {
  if (!hit) return null
  return (
    <div className="studio-hover-bar" role="status">
      <div className="studio-hover-main">
        {hit.harness && <HarnessIcon harness={hit.harness} size={13} />}
        <span className="studio-hover-title">{hit.title}</span>
        {hit.harness && <span className="pill studio-hover-tag">{hit.harness}</span>}
        {hit.status && <span className="studio-hover-status">{STATUS_LABEL[hit.status] ?? hit.status}</span>}
      </div>
      <span className="studio-hover-sub">{hit.subtitle}</span>
    </div>
  )
}

export function PixelStudioPane(props: PixelStudioPaneProps) {
  const compactCanvasRef = useRef<HTMLCanvasElement | null>(null)
  const modalCanvasRef = useRef<HTMLCanvasElement | null>(null)
  const compactEngineRef = useRef<DioramaEngine | null>(null)
  const modalEngineRef = useRef<DioramaEngine | null>(null)

  const [hovered, setHovered] = useState<HitBox | null>(null)
  const [modalHovered, setModalHovered] = useState<HitBox | null>(null)
  const [expanded, setExpanded] = useState(false)

  const backdrop: DioramaBackdrop = props.theme === 'dark' ? 'walnut' : 'transparent'
  const projection = useMemo(
    () => projectThreadsToStudio({ threads: props.threads, rulings: props.rulings, secBusy: props.secBusy, dreamer: props.dreamerRunning }),
    [props.threads, props.rulings, props.secBusy, props.dreamerRunning],
  )
  const pendingTotal = props.focusBadgeCount

  const handlePick = useCallback((hit: HitBox) => {
    if (hit.actionType === 'open-thread') props.onOpenThread(hit.threadId ?? hit.id)
    else props.onOpenFocus()
  }, [props.onOpenThread, props.onOpenFocus])

  const pickRef = useRef(handlePick)
  pickRef.current = handlePick

  useEffect(() => {
    const canvas = compactCanvasRef.current
    if (!canvas) return
    const engine = new DioramaEngine(canvas, {
      mode: 'compact', zoom: 1, backdrop,
      onPick: hit => pickRef.current(hit), onHoverChange: setHovered,
    })
    compactEngineRef.current = engine
    return () => { engine.destroy(); compactEngineRef.current = null }
  }, [])

  useEffect(() => {
    compactEngineRef.current?.setBackdrop(backdrop)
    modalEngineRef.current?.setBackdrop(backdrop)
  }, [backdrop])

  useEffect(() => {
    compactEngineRef.current?.update(projection.snapshot)
    modalEngineRef.current?.update(projection.snapshot)
  }, [projection.snapshot])

  useEffect(() => {
    if (!expanded) { setModalHovered(null); return }
    const canvas = modalCanvasRef.current
    if (!canvas) return
    const engine = new DioramaEngine(canvas, {
      mode: 'expanded', zoom: 2, backdrop,
      onPick: hit => { setExpanded(false); pickRef.current(hit) },
      onHoverChange: setModalHovered,
    })
    engine.update(projection.snapshot)
    modalEngineRef.current = engine
    const onKeyDown = (e: KeyboardEvent) => { if (e.key === 'Escape') setExpanded(false) }
    window.addEventListener('keydown', onKeyDown)
    return () => { window.removeEventListener('keydown', onKeyDown); engine.destroy(); modalEngineRef.current = null }
  }, [expanded])

  return (
    <section className="studio-pane" aria-label="工作室实景">
      <header className="studio-head">
        <div className="studio-head-left">
          <span className="studio-title">工作室实景</span>
          <span className="studio-sub tabular">· {projection.activeCount} 位在岗</span>
          {projection.overflowCount > 0 && <span className="pill studio-overflow tabular">+{projection.overflowCount} 位</span>}
          {pendingTotal > 0 && (
            <button type="button" className="pill pill-brass studio-pending-btn tabular" onClick={props.onOpenFocus}>
              {pendingTotal} 项待处理
            </button>
          )}
        </div>
        <div className="studio-head-ctrls">
          <button type="button" className="studio-btn" onClick={() => setExpanded(true)}>
            <Maximize2 size={12} /><span>展开全景</span>
          </button>
          <button type="button" className="studio-btn" onClick={props.onClose} aria-label="收起工作室实景">
            <X size={12} /><span>收起</span>
          </button>
        </div>
      </header>

      <div className="studio-stage">
        <canvas ref={compactCanvasRef} className="studio-canvas" />
        <StudioHoverBar hit={hovered} />
      </div>

      {expanded && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="工作室全景" onClick={e => { if (e.target === e.currentTarget) setExpanded(false) }}>
          <div className="modal-card studio-modal-card">
            <div className="modal-head">
              <div className="studio-head-left">
                <span className="studio-title">工作室全景</span>
                <span className="studio-sub tabular">· {projection.activeCount} 位在岗</span>
                {projection.overflowCount > 0 && <span className="pill studio-overflow tabular">+{projection.overflowCount} 位</span>}
              </div>
              <button type="button" className="btn btn-sm btn-ghost" onClick={() => setExpanded(false)} aria-label="关闭全景">
                <X size={14} /><span>关闭</span>
              </button>
            </div>
            <div className="studio-modal-stage">
              <canvas ref={modalCanvasRef} className="studio-canvas" />
              <StudioHoverBar hit={modalHovered} />
            </div>
          </div>
        </div>
      )}
    </section>
  )
}

export default PixelStudioPane
