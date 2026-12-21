/** 桌面直连工位就地执行器、模型与推理强度快切胶囊弹窗（支持平滑切换与带上下文交接）。 */
import { ArrowRightLeft, Check, ChevronDown, Settings2 } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { api } from '../../lib/api'
import type { AppSettings, HarnessProbe, ProviderSummary, ThreadRecord, WorkerHarnessId } from '../../types'
import { HarnessIcon, harnessDisplayName } from '../HarnessIcon'

const EFFORTS = [
  ['', '默认'],
  ['low', 'low'],
  ['medium', 'medium'],
  ['high', 'high'],
  ['xhigh', 'xhigh'],
] as const

const FALLBACK_IDS: readonly WorkerHarnessId[] = ['pi', 'claude', 'codex', 'mcode', 'omp', 'opencode', 'gemini']

function sortProbes(harnesses: readonly HarnessProbe[]): readonly HarnessProbe[] {
  const rank = (h: HarnessProbe) => (h.readiness === 'ready' ? 0 : h.readiness === 'needs_auth' || h.available ? 1 : 2)
  return [...harnesses].sort((a, b) => rank(a) - rank(b))
}

export function ComposerHarnessMenu(props: {
  readonly harnessId?: string
  readonly harnessLabel: string
  readonly thread?: ThreadRecord
  readonly busy: boolean
  readonly hasHistory?: boolean
  readonly harnesses?: readonly HarnessProbe[]
  readonly providers?: readonly ProviderSummary[]
  readonly settings?: AppSettings
  readonly onHashSwitch: (target: string) => Promise<void>
  readonly onThreadUpdated?: (th?: ThreadRecord) => void
  readonly onOpenSettings?: () => void
  readonly onToast?: (msg: string) => void
}) {
  const [open, setOpen] = useState(false)
  const [pending, setPending] = useState(false)
  const wrapRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!open) return
    const onDoc = (e: MouseEvent) => { if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false) }
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false) }
    document.addEventListener('mousedown', onDoc)
    document.addEventListener('keydown', onKey)
    return () => { document.removeEventListener('mousedown', onDoc); document.removeEventListener('keydown', onKey) }
  }, [open])

  const th = props.thread
  const curId = (th?.harness ?? props.harnessId ?? 'pi') as WorkerHarnessId
  const probes = props.harnesses ?? []
  const sortedInstalled = useMemo(() => {
    if (!probes.length) {
      return FALLBACK_IDS.map<HarnessProbe>(id => ({ id, label: harnessDisplayName(id), available: true, readiness: 'ready', authSource: id === 'pi' ? 'byok' : 'native' }))
    }
    return sortProbes(probes).filter(h => h.id === 'pi' || (h.available && h.readiness !== 'disabled'))
  }, [probes])
  const hiddenUninstalled = probes.filter(h => h.id !== 'pi' && !h.available && h.readiness !== 'disabled').length

  const curProbe = probes.find(h => h.id === curId)
  const override = props.settings?.harnesses?.overrides?.[curId]
  const rawModel = th?.model || override?.model || curProbe?.detectedConfig?.model
  const shortModel = rawModel ? rawModel.split('/').pop() : undefined
  const activeEffort = th?.effort || override?.effort
  const buttonText = th
    ? `${harnessDisplayName(curId)}${shortModel ? ` · ${shortModel}` : ''}${activeEffort ? ` (${activeEffort})` : ''}`
    : props.harnessLabel

  const nativeModels = curProbe?.detectedConfig?.availableModels ?? []
  const selectedModelVal = th?.model ? `${th.provider ?? ''}::${th.model}` : ''
  const knownModelVals = useMemo(() => {
    const s = new Set<string>(nativeModels.map(m => `::${m}`))
    for (const p of props.providers ?? []) for (const m of p.models) s.add(`${p.id}::${m.id}`)
    return s
  }, [nativeModels, props.providers])

  const switchHarness = async (target: WorkerHarnessId, mode: 'switch' | 'handoff') => {
    if (pending) return
    if (!th) { setOpen(false); await props.onHashSwitch(target); return }
    setPending(true)
    try {
      const updated = mode === 'handoff'
        ? await api.handoffThread(th.id, target)
        : await api.updateThread(th.id, { harness: target })
      props.onThreadUpdated?.(updated)
      props.onToast?.(mode === 'handoff' ? `已带上下文交接给 ${harnessDisplayName(target)}` : `已切换执行器为 ${harnessDisplayName(target)}`)
      setOpen(false)
    } catch (e) { props.onToast?.(e instanceof Error ? e.message : String(e)) }
    finally { setPending(false) }
  }

  const updateModel = async (encoded: string) => {
    if (!th || pending) return
    setPending(true)
    try {
      if (!encoded) {
        const updated = await api.updateThread(th.id, { provider: '', model: '' })
        props.onThreadUpdated?.(updated)
        props.onToast?.('已恢复跟随执行器默认模型')
      } else {
        const sep = encoded.indexOf('::')
        const prov = sep >= 0 ? encoded.slice(0, sep) : ''
        const mod = sep >= 0 ? encoded.slice(sep + 2) : encoded
        const updated = await api.updateThread(th.id, { provider: prov, model: mod })
        props.onThreadUpdated?.(updated)
        props.onToast?.(`模型已设为 ${mod}`)
      }
    } catch (e) { props.onToast?.(e instanceof Error ? e.message : String(e)) }
    finally { setPending(false) }
  }

  const updateEffort = async (effort: string) => {
    if (!th || pending) return
    setPending(true)
    try {
      const updated = await api.updateThread(th.id, { effort })
      props.onThreadUpdated?.(updated)
    } catch (e) { props.onToast?.(e instanceof Error ? e.message : String(e)) }
    finally { setPending(false) }
  }

  return (
    <div ref={wrapRef} className="composer-pop-anchor">
      <button
        type="button"
        className={`composer-harness-btn${open ? ' is-open' : ''}`}
        data-testid="composer-harness-btn"
        aria-expanded={open}
        onClick={() => setOpen(v => !v)}
        title="切换当前工位执行器、模型与推理强度"
      >
        <HarnessIcon harness={curId} size={13} />
        <span className="composer-ctx-label">{buttonText}</span>
        <ChevronDown size={11} />
      </button>

      {open && (
        <div className="composer-ctx-popover composer-harness-popover" role="menu" aria-label="切换执行器与模型">
          <div className="composer-pop-head">切换当前工位执行器</div>
          {sortedInstalled.map(h => {
            const active = h.id === curId
            const ov = props.settings?.harnesses?.overrides?.[h.id]
            const tag = h.readiness === 'needs_auth' ? '需登录' : (ov?.providerId || h.authSource === 'byok') ? 'BYOK' : h.authSource === 'native' ? '原生' : ''
            const tagCls = h.readiness === 'needs_auth' ? 'pill-brass' : (ov?.providerId || h.authSource === 'byok') ? 'pill-slate' : 'pill-sage'
            return (
              <div key={h.id} className="composer-harness-row">
                <button
                  type="button"
                  role="menuitemradio"
                  aria-checked={active}
                  data-testid={`composer-harness-opt-${h.id}`}
                  disabled={pending}
                  className={`composer-pop-item${active ? ' is-selected' : ''}`}
                  onClick={() => { if (active) setOpen(false); else void switchHarness(h.id, 'switch') }}
                >
                  <span className="composer-pop-title"><HarnessIcon harness={h.id} size={13} /> {harnessDisplayName(h.id)}</span>
                  <span className="composer-pop-right">
                    {tag && <span className={`pill ${tagCls}`}>{tag}</span>}
                    {active && <Check size={13} />}
                  </span>
                </button>
                {th && props.hasHistory && !active && (
                  <button
                    type="button"
                    className="btn btn-xs btn-ghost"
                    data-testid={`composer-handoff-${h.id}`}
                    disabled={pending || props.busy}
                    title={props.busy ? '回复中请先停止再交接' : `带上下文交接给 ${harnessDisplayName(h.id)}`}
                    onClick={() => void switchHarness(h.id, 'handoff')}
                  >
                    <ArrowRightLeft size={11} /> 交接
                  </button>
                )}
              </div>
            )
          })}
          {hiddenUninstalled > 0 && <div className="gov-row-sub">其余 {hiddenUninstalled} 个未安装执行器已收起</div>}

          {th && (
            <div className="composer-harness-sec">
              <span className="field-label">本工位模型</span>
              <select
                className="select select-sm mono"
                data-testid="composer-model-select"
                value={selectedModelVal}
                disabled={pending}
                onChange={e => void updateModel(e.target.value)}
              >
                <option value="">跟随执行器默认</option>
                {th.model && !knownModelVals.has(selectedModelVal) && (
                  <option value={selectedModelVal}>{th.provider ? `${th.provider} / ${th.model}` : th.model}</option>
                )}
                {nativeModels.length > 0 && (
                  <optgroup label="客户端原生模型">
                    {nativeModels.map(m => <option key={`native::${m}`} value={`::${m}`}>{m}</option>)}
                  </optgroup>
                )}
                {(props.providers ?? []).map(p => (
                  <optgroup key={p.id} label={`自定义：${p.name ?? p.id}`}>
                    {p.models.map(m => <option key={`${p.id}::${m.id}`} value={`${p.id}::${m.id}`}>{m.name ?? m.id}</option>)}
                  </optgroup>
                ))}
              </select>

              <span className="field-label">推理强度</span>
              <div className="composer-effort-row">
                {EFFORTS.map(([val, label]) => (
                  <button
                    key={label}
                    type="button"
                    data-testid={`composer-effort-${val || 'default'}`}
                    disabled={pending}
                    className={`btn btn-xs btn-ghost${(th.effort ?? '') === val ? ' is-active' : ''}`}
                    onClick={() => void updateEffort(val)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
          )}

          {props.onOpenSettings && (
            <>
              <div className="dropdown-divider" />
              <button type="button" role="menuitem" className="composer-pop-item" onClick={() => { setOpen(false); props.onOpenSettings?.() }}>
                <span className="composer-pop-title"><Settings2 size={13} /> 配置执行器与一键测通…</span>
              </button>
            </>
          )}
        </div>
      )}
    </div>
  )
}
