import { BookOpen, ChevronRight, Cpu, KeyRound, Laptop, LogOut, Moon, QrCode, RefreshCw, Settings, Shield, Smartphone, Sun, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { api } from '../../lib/api'
import { isLoopbackHostname, LOCAL_FLEET_KEY, parsePairInput } from '../../lib/fleet-store'
import type { FleetDeviceEntry, HarnessProbe, MobileNodeIdentityView, ProviderSummary, RelayNodeSummaryView } from '../../types'
import { MobileInstallBar } from '../MobileInstallBar'
import { MobileQrScannerModal } from '../MobileQrScannerModal'
import type { GovTabId } from '../governance/GovernanceModal'

interface ProbeResult { readonly online: boolean; readonly authenticated: boolean; readonly nodeName?: string; readonly pendingRulings: number; readonly activeThreads: number }

interface MobileHostsScreenProps {
  readonly theme: 'light' | 'dark'
  readonly isLoopback: boolean
  readonly activeKey: string
  readonly currentNode?: MobileNodeIdentityView
  readonly entries: readonly FleetDeviceEntry[]
  readonly relayNodes: readonly RelayNodeSummaryView[]
  readonly providers: readonly ProviderSummary[]
  readonly harnesses: readonly HarnessProbe[]
  readonly onSelectKey: (key: string) => void
  readonly onSelectRelayNode: (nodeId: string) => void
  readonly onRemoveKey: (key: string) => void
  readonly onAddEntry: (entry: FleetDeviceEntry) => void
  readonly onOpenMobilePair: () => void
  readonly onOpenGov: (tab: GovTabId) => void
  readonly onToggleTheme: () => void
  readonly onLogout: () => void
  readonly onToast: (msg: string) => void
}

const VIA_LABELS: Record<FleetDeviceEntry['via'], string> = { tunnel: '穿透', relay: '中继', lan: '内网', local: '本机' }

export function MobileHostsScreen(props: MobileHostsScreenProps) {
  const [probes, setProbes] = useState<Record<string, ProbeResult>>({})
  const [probing, setProbing] = useState(false)
  const [showScanner, setShowScanner] = useState(false)
  const [scanBusy, setScanBusy] = useState(false)
  const [scanError, setScanError] = useState('')

  const probeAll = useCallback(async () => {
    setProbing(true)
    try {
      const targets = props.entries.map(async entry => [entry.key, await api.probeFleetEntry(entry)] as const)
      const localProbe = isLoopbackHostname()
        ? api.probeFleetEntry({ key: LOCAL_FLEET_KEY, nodeId: 'local', nodeName: '本机', baseUrl: '', via: 'local', lastSeenAt: '' }).then(res => [LOCAL_FLEET_KEY, res] as const)
        : null
      const pairs = await Promise.all(localProbe ? [localProbe, ...targets] : targets)
      const next: Record<string, ProbeResult> = {}
      for (const [k, v] of pairs) next[k] = v
      setProbes(next)
    } finally { setProbing(false) }
  }, [props.entries])

  useEffect(() => { void probeAll() }, [probeAll])

  const handleScanned = async (rawText: string) => {
    const parsed = parsePairInput(rawText)
    if (!parsed?.token) { setScanError('识别到的二维码缺少 #pair= 一次性令牌'); return }
    setScanError(''); setScanBusy(true)
    try {
      const res = await api.claimRemotePairAt(parsed.baseUrl, { token: parsed.token })
      const nodeId = res.node?.nodeId ?? parsed.nodeId ?? parsed.baseUrl
      const nodeName = res.node?.nodeName || parsed.nodeId || parsed.baseUrl
      props.onAddEntry({
        key: nodeId, nodeId, nodeName, platform: res.node?.platform, baseUrl: parsed.baseUrl,
        sessionToken: res.sessionToken, deviceId: res.device?.id, via: parsed.via, lastSeenAt: new Date().toISOString(),
      })
      props.onToast(`已扫码绑定并切换至「${nodeName}」`)
      setShowScanner(false)
    } catch (err) {
      setScanError(err instanceof Error ? err.message : '扫码配对失败')
    } finally { setScanBusy(false) }
  }

  const showLocal = isLoopbackHostname()
  const localProbe = probes[LOCAL_FLEET_KEY]
  const availHarnesses = props.harnesses.filter(h => h.available)
  const unpairedRelay = props.relayNodes.filter(rn => !props.entries.some(e => e.nodeId === rn.nodeId))

  return (
    <div className="mob-screen">
      <header className="mob-head">
        <div className="mob-head-left">
          <h1 className="mob-head-title">主机与设置</h1>
        </div>
        <div className="mob-head-actions">
          <button type="button" className="btn btn-ghost mob-head-icon-btn" aria-label="刷新主机状态" disabled={probing} onClick={() => void probeAll()}>
            <RefreshCw size={16} />
          </button>
          <button type="button" className="btn btn-ghost mob-head-icon-btn" aria-label="切换主题" onClick={props.onToggleTheme}>
            {props.theme === 'dark' ? <Sun size={17} /> : <Moon size={17} />}
          </button>
        </div>
      </header>

      <div className="mob-scroll">
        <MobileInstallBar />

        <section className="mob-bucket">
          <div className="mob-bucket-head"><Laptop size={13} /> 已接入工作站</div>
          <button type="button" className="btn btn-primary mob-cta-full" onClick={() => { setScanError(''); setShowScanner(true) }}>
            <QrCode size={15} /> 扫码添加新电脑
          </button>

          {showLocal && (
            <div className={`fleet-row${props.activeKey === LOCAL_FLEET_KEY ? ' is-active' : ''}`}>
              <div className="fleet-row-main">
                <div className="fleet-row-title">
                  <span>{localProbe?.nodeName || props.currentNode?.nodeName || '本机电脑'}</span>
                  <span className="pill">本机</span>
                  {props.activeKey === LOCAL_FLEET_KEY && <span className="pill pill-sage">当前</span>}
                </div>
                <div className="fleet-row-sub mono tabular">
                  {localProbe ? `在线 · 待裁 ${localProbe.pendingRulings} · 工位 ${localProbe.activeThreads}` : '127.0.0.1 直连'}
                </div>
              </div>
              {props.activeKey !== LOCAL_FLEET_KEY && (
                <button type="button" className="btn btn-primary btn-sm" onClick={() => props.onSelectKey(LOCAL_FLEET_KEY)}>切回本机</button>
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
                    {isActive && <span className="pill pill-sage">当前</span>}
                  </div>
                  <div className="fleet-row-sub tabular">
                    {!pr ? <span className="muted">探测中…</span>
                      : !pr.online ? <span className="pill pill-rust">离线</span>
                      : !pr.authenticated ? <span className="pill pill-brass">需重连</span>
                      : <span className="pill pill-sage">在线 · 待裁 {pr.pendingRulings} · 工位 {pr.activeThreads}</span>}
                  </div>
                </div>
                <div className="fleet-row-actions">
                  {!isActive && <button type="button" className="btn btn-primary btn-sm" onClick={() => props.onSelectKey(entry.key)}>切换</button>}
                  <button type="button" className="btn btn-ghost btn-sm" aria-label="移除主机" onClick={() => props.onRemoveKey(entry.key)}><Trash2 size={14} /></button>
                </div>
              </div>
            )
          })}

          {unpairedRelay.map(rn => (
            <div key={rn.nodeId} className="fleet-row">
              <div className="fleet-row-main">
                <div className="fleet-row-title"><span>{rn.nodeName}</span><span className={`pill ${rn.online ? 'pill-sage' : 'pill-rust'}`}>{rn.online ? '在线' : '离线'}</span></div>
                <div className="fleet-row-sub mono">{rn.platform} · {rn.nodeId}</div>
              </div>
              <button type="button" className="btn btn-sm" disabled={!rn.online} onClick={() => props.onSelectRelayNode(rn.nodeId)}>接入</button>
            </div>
          ))}
        </section>

        <section className="mob-bucket">
          <div className="mob-bucket-head"><Cpu size={13} /> 模型与执行器概览</div>
          <button type="button" className="mob-nav-item" onClick={() => props.onOpenGov('settings')}>
            <div className="mob-nav-item-main">
              <span className="mob-nav-item-title">模型源与路由配置</span>
              <span className="mob-nav-item-sub tabular">{props.providers.length} 个模型源 · {availHarnesses.length} 个可用执行器</span>
            </div>
            <ChevronRight size={16} className="muted" />
          </button>
        </section>

        <section className="mob-bucket">
          <div className="mob-bucket-head"><Settings size={13} /> 治理与系统</div>
          <button type="button" className="mob-nav-item" onClick={() => props.onOpenGov('connectors')}>
            <span className="mob-nav-item-ico"><KeyRound size={16} /></span>
            <span className="mob-nav-item-main"><span className="mob-nav-item-title">安全卡凭据库 (API / SSH / Token / TLS)</span></span>
            <ChevronRight size={16} className="muted" />
          </button>
          <button type="button" className="mob-nav-item" onClick={() => props.onOpenGov('recipes')}>
            <span className="mob-nav-item-ico"><Shield size={16} /></span>
            <span className="mob-nav-item-main"><span className="mob-nav-item-title">工作流配方与护栏</span></span>
            <ChevronRight size={16} className="muted" />
          </button>
          <button type="button" className="mob-nav-item" onClick={() => props.onOpenGov('memory')}>
            <span className="mob-nav-item-ico"><BookOpen size={16} /></span>
            <span className="mob-nav-item-main"><span className="mob-nav-item-title">长期记忆库</span></span>
            <ChevronRight size={16} className="muted" />
          </button>
          {props.isLoopback && (
            <button type="button" className="mob-nav-item" onClick={props.onOpenMobilePair}>
              <span className="mob-nav-item-ico"><Smartphone size={16} /></span>
              <span className="mob-nav-item-main"><span className="mob-nav-item-title">生成手机配对二维码</span></span>
              <ChevronRight size={16} className="muted" />
            </button>
          )}
          <button type="button" className="mob-nav-item" onClick={props.onToggleTheme}>
            <span className="mob-nav-item-ico">{props.theme === 'dark' ? <Sun size={16} /> : <Moon size={16} />}</span>
            <span className="mob-nav-item-main"><span className="mob-nav-item-title">切换日间 / 胡桃夜灯主题</span></span>
            <ChevronRight size={16} className="muted" />
          </button>
          {!props.isLoopback && (
            <button type="button" className="mob-nav-item is-danger" onClick={props.onLogout}>
              <span className="mob-nav-item-ico"><LogOut size={16} /></span>
              <span className="mob-nav-item-main"><span className="mob-nav-item-title">断开此手机配对</span></span>
            </button>
          )}
        </section>
      </div>

      {showScanner && (
        <MobileQrScannerModal onClose={() => setShowScanner(false)} onDecoded={handleScanned} busy={scanBusy} error={scanError} />
      )}
    </div>
  )
}
