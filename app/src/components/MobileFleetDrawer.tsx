/** 多设备 Fleet 切换与配对抽屉：实时探测各主机状态、扫码绑定新主机、一键切换操控与 PWA 安装引导。 */
import { Laptop, Plus, RefreshCw, ShieldAlert, Trash2, X } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { api } from '../lib/api'
import { isLoopbackHostname, LOCAL_FLEET_KEY, parsePairInput } from '../lib/fleet-store'
import type { FleetDeviceEntry, MobileNodeIdentityView, RelayNodeSummaryView } from '../types'
import { MobileFleetAddForm } from './MobileFleetAddForm'
import { MobileInstallBar } from './MobileInstallBar'
import { MobileQrScannerModal } from './MobileQrScannerModal'

interface ProbeResult {
  readonly online: boolean
  readonly authenticated: boolean
  readonly nodeName?: string
  readonly pendingRulings: number
  readonly activeThreads: number
}

interface MobileFleetDrawerProps {
  readonly isLoopback: boolean
  readonly activeKey: string
  readonly currentNode?: MobileNodeIdentityView
  readonly entries: readonly FleetDeviceEntry[]
  readonly relayNodes?: readonly RelayNodeSummaryView[]
  readonly onClose: () => void
  readonly onSelectKey: (key: string) => void
  readonly onSelectRelayNode: (nodeId: string) => void
  readonly onRemoveKey: (key: string) => void
  readonly onAddEntry: (entry: FleetDeviceEntry) => void
  readonly onToast: (msg: string) => void
}

const VIA_LABELS: Record<FleetDeviceEntry['via'], string> = { tunnel: '公网穿透', relay: '中继', lan: '内网', local: '本机' }

export function MobileFleetDrawer(props: MobileFleetDrawerProps) {
  const [probes, setProbes] = useState<Record<string, ProbeResult>>({})
  const [probing, setProbing] = useState(false)
  const [showAdd, setShowAdd] = useState(props.entries.length === 0 && !isLoopbackHostname())
  const [showScanner, setShowScanner] = useState(false)
  const [scanBusy, setScanBusy] = useState(false)
  const [scanError, setScanError] = useState('')

  const probeAll = useCallback(async () => {
    setProbing(true)
    try {
      const targets = props.entries.map(async entry => [entry.key, await api.probeFleetEntry(entry)] as const)
      const localProbe = isLoopbackHostname()
        ? api.probeFleetEntry({ key: LOCAL_FLEET_KEY, nodeId: 'local', nodeName: '本机', baseUrl: '', via: 'local', lastSeenAt: '' })
          .then(res => [LOCAL_FLEET_KEY, res] as const)
        : null
      const pairs = await Promise.all(localProbe ? [localProbe, ...targets] : targets)
      const next: Record<string, ProbeResult> = {}
      for (const [k, v] of pairs) next[k] = v
      setProbes(next)
    } finally {
      setProbing(false)
    }
  }, [props.entries])

  useEffect(() => { void probeAll() }, [probeAll])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !showScanner) props.onClose() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [props, showScanner])

  const handleScanned = async (rawText: string) => {
    const parsed = parsePairInput(rawText)
    if (!parsed?.token) { setScanError('识别到的二维码缺少 #pair= 一次性令牌'); return }
    setScanError('')
    setScanBusy(true)
    try {
      const res = await api.claimRemotePairAt(
        parsed.baseUrl,
        { token: parsed.token },
        parsed.e2eKey ? { nodeId: parsed.nodeId, e2eKey: parsed.e2eKey } : undefined,
      )
      const nodeId = res.node?.nodeId ?? parsed.nodeId ?? parsed.baseUrl
      const nodeName = res.node?.nodeName || parsed.nodeId || parsed.baseUrl
      props.onAddEntry({
        key: nodeId, nodeId, nodeName, platform: res.node?.platform, baseUrl: parsed.baseUrl,
        sessionToken: res.sessionToken, ...(parsed.e2eKey ? { e2eKey: parsed.e2eKey } : {}),
        deviceId: res.device?.id, via: parsed.via, lastSeenAt: new Date().toISOString(),
      })
      props.onToast(`已扫码绑定并切换至「${nodeName}」`)
      setShowScanner(false)
      props.onClose()
    } catch (err) {
      setScanError(err instanceof Error ? err.message : '扫码配对失败')
    } finally {
      setScanBusy(false)
    }
  }

  const showLocalOption = isLoopbackHostname()
  const localProbe = probes[LOCAL_FLEET_KEY]
  const unpairedRelayNodes = (props.relayNodes ?? []).filter(rn => !props.entries.some(e => e.nodeId === rn.nodeId))

  return (
    <>
      <div className="modal-backdrop" onClick={e => { if (e.target === e.currentTarget) props.onClose() }}>
        <div className="modal-card mobile-fleet-modal" role="dialog" aria-modal="true" aria-label="多设备 Fleet 切换">
          <div className="modal-head">
            <span className="topbar-group"><Laptop size={16} /><strong>多设备操控切换</strong></span>
            <span className="topbar-group">
              <button type="button" className="btn btn-ghost btn-xs" onClick={() => void probeAll()} disabled={probing} title="探测在线状态"><RefreshCw size={13} /></button>
              <button type="button" className="btn btn-ghost btn-xs" onClick={props.onClose} title="关闭 (Esc)"><X size={15} /></button>
            </span>
          </div>

          <div className="modal-body">
            <button type="button" className="btn btn-primary fleet-scan-btn" onClick={() => { setScanError(''); setShowScanner(true) }}>
              📷 扫码添加另一台电脑
            </button>

            <div className="fleet-list">
              {showLocalOption && (
                <div className={`fleet-row${props.activeKey === LOCAL_FLEET_KEY ? ' is-active' : ''}`}>
                  <div className="fleet-row-main">
                    <div className="fleet-row-title">
                      <span>{localProbe?.nodeName || props.currentNode?.nodeName || '本机电脑'}</span>
                      <span className="pill">本机</span>
                      {props.activeKey === LOCAL_FLEET_KEY && <span className="pill pill-sage">当前操控中</span>}
                    </div>
                    <div className="fleet-row-sub mono tabular">
                      {localProbe ? `在线 · 待裁 ${localProbe.pendingRulings} · 工位 ${localProbe.activeThreads}` : '127.0.0.1 直连'}
                    </div>
                  </div>
                  {props.activeKey !== LOCAL_FLEET_KEY && (
                    <button type="button" className="btn btn-primary btn-sm" onClick={() => { props.onSelectKey(LOCAL_FLEET_KEY); props.onClose() }}>
                      切回本机
                    </button>
                  )}
                </div>
              )}

              {props.entries.map(entry => {
                const pr = probes[entry.key]
                const isActive = props.activeKey === entry.key
                return (
                  <div key={entry.key} className={`fleet-row${isActive ? ' is-active' : ''}`}>
                    <div className="fleet-row-main">
                      <div className="fleet-row-title">
                        <span>{pr?.nodeName || entry.nodeName}</span>
                        <span className="pill">{VIA_LABELS[entry.via]}</span>
                        {isActive && <span className="pill pill-sage">当前操控中</span>}
                      </div>
                      <div className="fleet-row-sub tabular">
                        {!pr ? <span className="muted">探测中…</span>
                          : !pr.online ? <span className="pill pill-rust">离线</span>
                          : !pr.authenticated ? <span className="pill pill-brass"><ShieldAlert size={11} /> 需重新配对</span>
                          : <span className="pill pill-sage">在线 · 待裁 {pr.pendingRulings} · 工位 {pr.activeThreads}</span>}
                        <span className="mono muted">{entry.baseUrl}</span>
                      </div>
                    </div>
                    <div className="fleet-row-actions">
                      {!isActive && (
                        <button type="button" className="btn btn-primary btn-sm" onClick={() => { props.onSelectKey(entry.key); props.onClose() }}>
                          切换操控
                        </button>
                      )}
                      <button type="button" className="btn btn-ghost btn-sm" title="移除该设备" onClick={() => props.onRemoveKey(entry.key)}>
                        <Trash2 size={13} />
                      </button>
                    </div>
                  </div>
                )
              })}

              {unpairedRelayNodes.map(rn => (
                <div key={rn.nodeId} className="fleet-row">
                  <div className="fleet-row-main">
                    <div className="fleet-row-title">
                      <span>{rn.nodeName}</span>
                      <span className="pill">中继发现</span>
                      <span className={`pill ${rn.online ? 'pill-sage' : 'pill-rust'}`}>{rn.online ? '在线' : '离线'}</span>
                    </div>
                    <div className="fleet-row-sub mono">{rn.platform} · {rn.nodeId}</div>
                  </div>
                  <button type="button" className="btn btn-sm" disabled={!rn.online} onClick={() => { props.onSelectRelayNode(rn.nodeId); props.onClose() }}>
                    配对接入
                  </button>
                </div>
              ))}

              {!showLocalOption && props.entries.length === 0 && unpairedRelayNodes.length === 0 && (
                <div className="sidebar-empty-hint">暂无已配对的电脑，请点击上方扫码或下方手动添加</div>
              )}
            </div>

            <div className="fleet-add-sec">
              <button type="button" className="btn btn-sm" onClick={() => setShowAdd(v => !v)}>
                <Plus size={14} /> {showAdd ? '收起手动添加' : '手动添加另一台电脑'}
              </button>
              {showAdd && (
                <MobileFleetAddForm onAdded={props.onAddEntry} onToast={props.onToast} onDone={props.onClose} />
              )}
            </div>

            <MobileInstallBar className="fleet-install-bar" />
          </div>
        </div>
      </div>

      {showScanner && (
        <MobileQrScannerModal
          onClose={() => setShowScanner(false)}
          onDecoded={handleScanned}
          busy={scanBusy}
          error={scanError}
        />
      )}
    </>
  )
}
