/** 输入框底栏多设备切换 + 工作区限定/快速添加胶囊条（桌面端）。 */
import { Check, ChevronDown, FolderGit2, Laptop, Plus, Smartphone, Sparkles } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { isLoopbackHostname, LOCAL_FLEET_KEY } from '../../lib/fleet-store'
import type { ComposerContextProps } from './types'
import { WorkspaceQuickAdd } from './WorkspaceQuickAdd'

interface ComposerContextBarProps {
  readonly mode: 'thread' | 'secretary'
  readonly context?: ComposerContextProps
}

const VIA_LABELS: Record<string, string> = { tunnel: '穿透', relay: '中继', lan: '内网', local: '本机' }

export function ComposerContextBar(props: ComposerContextBarProps) {
  const ctx = props.context
  const [openMenu, setOpenMenu] = useState<'device' | 'workspace' | null>(null)
  const wrapRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!openMenu) return
    const onDoc = (e: MouseEvent) => { if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpenMenu(null) }
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpenMenu(null) }
    document.addEventListener('mousedown', onDoc)
    document.addEventListener('keydown', onKey)
    return () => { document.removeEventListener('mousedown', onDoc); document.removeEventListener('keydown', onKey) }
  }, [openMenu])

  if (!ctx) return null

  const connTone = ctx.conn === 'open' ? 'is-open' : ctx.conn === 'connecting' ? 'is-warn' : 'is-err'
  const activeWs = ctx.workspaces.find(w => w.id === ctx.selectedWorkspaceId)
  const unpairedRelay = ctx.relayNodes.filter(rn => !ctx.fleetEntries.some(e => e.nodeId === rn.nodeId))
  const showLocal = isLoopbackHostname()

  return (
    <div ref={wrapRef} className="composer-context-bar">
      <div className="composer-pop-anchor">
        <button
          type="button"
          className={`composer-ctx-pill${openMenu === 'device' ? ' is-open' : ''}`}
          data-testid="composer-device-btn"
          aria-expanded={openMenu === 'device'}
          title={`当前操控设备：${ctx.fleetLabel}（点击切换或添加远程设备）`}
          onClick={() => setOpenMenu(m => (m === 'device' ? null : 'device'))}
        >
          <span className={`conn-dot ${connTone}`} />
          <Laptop size={12} />
          <span className="composer-ctx-label">{ctx.fleetLabel}</span>
          <ChevronDown size={11} />
        </button>

        {openMenu === 'device' && (
          <div className="composer-ctx-popover" role="menu" aria-label="指定操控设备">
            <div className="composer-pop-head">指定操控设备</div>
            {showLocal && (
              <button
                type="button"
                role="menuitemradio"
                aria-checked={ctx.activeFleetKey === LOCAL_FLEET_KEY}
                className={`composer-pop-item${ctx.activeFleetKey === LOCAL_FLEET_KEY ? ' is-selected' : ''}`}
                onClick={() => { ctx.onSelectFleetKey(LOCAL_FLEET_KEY); setOpenMenu(null) }}
              >
                <span className="composer-pop-title"><Laptop size={13} /> 本机（127.0.0.1）</span>
                <span className="composer-pop-right">
                  <span className="pill">直连</span>
                  {ctx.activeFleetKey === LOCAL_FLEET_KEY && <Check size={13} />}
                </span>
              </button>
            )}
            {ctx.fleetEntries.map(entry => {
              const active = ctx.activeFleetKey === entry.key
              return (
                <button
                  key={entry.key}
                  type="button"
                  role="menuitemradio"
                  aria-checked={active}
                  className={`composer-pop-item${active ? ' is-selected' : ''}`}
                  onClick={() => { ctx.onSelectFleetKey(entry.key); setOpenMenu(null) }}
                >
                  <span className="composer-pop-title">{entry.nodeName}</span>
                  <span className="composer-pop-right">
                    <span className="pill">{VIA_LABELS[entry.via] ?? entry.via}</span>
                    {active && <Check size={13} />}
                  </span>
                </button>
              )
            })}
            {unpairedRelay.map(rn => (
              <button
                key={rn.nodeId}
                type="button"
                role="menuitem"
                disabled={!rn.online}
                className="composer-pop-item"
                onClick={() => { ctx.onSelectRelayNode(rn.nodeId); setOpenMenu(null) }}
              >
                <span className="composer-pop-title">{rn.nodeName}</span>
                <span className={`pill ${rn.online ? 'pill-sage' : 'pill-rust'}`}>{rn.online ? '中继在线' : '离线'}</span>
              </button>
            ))}
            <div className="dropdown-divider" />
            <button type="button" role="menuitem" className="composer-pop-item" onClick={() => { setOpenMenu(null); ctx.onOpenFleet() }}>
              <span className="composer-pop-title"><Plus size={13} /> 管理 / 添加远程设备…</span>
            </button>
            {ctx.isLoopback && ctx.onOpenMobilePair && (
              <button type="button" role="menuitem" className="composer-pop-item" onClick={() => { setOpenMenu(null); ctx.onOpenMobilePair?.() }}>
                <span className="composer-pop-title"><Smartphone size={13} /> 手机扫码配对…</span>
              </button>
            )}
          </div>
        )}
      </div>

      {props.mode === 'secretary' && (
        <div className="composer-pop-anchor">
          <button
            type="button"
            className={`composer-ctx-pill${activeWs ? ' is-pinned' : ''}${openMenu === 'workspace' ? ' is-open' : ''}`}
            data-testid="composer-workspace-btn"
            aria-expanded={openMenu === 'workspace'}
            title={activeWs ? `已指定工作区：${activeWs.id} (${activeWs.repository})` : '自动匹配工作区（点击指定项目或添加本地文件夹）'}
            onClick={() => setOpenMenu(m => (m === 'workspace' ? null : 'workspace'))}
          >
            <FolderGit2 size={12} />
            <span className="composer-ctx-label">{activeWs ? activeWs.id : '自动匹配'}</span>
            <ChevronDown size={11} />
          </button>

          {openMenu === 'workspace' && (
            <div className="composer-ctx-popover composer-ws-popover" role="menu" aria-label="指定工作区或添加文件夹">
              <div className="composer-pop-head">工作区范围</div>
              <button
                type="button"
                role="menuitemradio"
                aria-checked={!activeWs}
                data-testid="composer-ws-option-auto"
                className={`composer-pop-item${!activeWs ? ' is-selected' : ''}`}
                onClick={() => { ctx.onSelectWorkspace(undefined); setOpenMenu(null) }}
              >
                <span className="composer-pop-title"><Sparkles size={13} /> 自动匹配</span>
                <span className="composer-pop-right">
                  <span className="muted">按对话内容路由</span>
                  {!activeWs && <Check size={13} />}
                </span>
              </button>

              {ctx.workspaces.length > 0 && <div className="composer-ws-list">
                {ctx.workspaces.map(w => {
                  const active = activeWs?.id === w.id
                  return (
                    <button
                      key={w.id}
                      type="button"
                      role="menuitemradio"
                      aria-checked={active}
                      data-testid={`composer-ws-option-${w.id}`}
                      className={`composer-pop-item composer-ws-item${active ? ' is-selected' : ''}`}
                      onClick={() => { ctx.onSelectWorkspace(w.id); setOpenMenu(null) }}
                    >
                      <div className="composer-ws-main">
                        <span className="composer-pop-title"><FolderGit2 size={13} /> <span className="mono">{w.id}</span></span>
                        <span className="composer-ws-path mono" title={w.repository}>{w.kind === 'space' ? (w.description || w.repository) : w.repository}</span>
                      </div>
                      <span className="composer-pop-right">
                        <span className={`pill ${w.kind === 'space' ? 'pill-sage' : 'mono'}`}>{w.kind === 'space' ? '空间' : (w.editMode === 'in-place' ? '目录' : w.baseBranch)}</span>
                        {active && <Check size={13} />}
                      </span>
                    </button>
                  )
                })}
              </div>}

              <div className="dropdown-divider" />
              <WorkspaceQuickAdd
                isLoopback={ctx.isLoopback}
                onAddFolder={ctx.onAddWorkspaceFolder}
                onDone={msg => { setOpenMenu(null); ctx.onToast(msg) }}
              />
            </div>
          )}
        </div>
      )}
    </div>
  )
}
