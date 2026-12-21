/** 工位底栏「能力与审批微胶囊」与上下文/缓存水位标签：收口审批档位、快捷授权撤销、Skill/MCP 启停。 */
import { ChevronDown, ExternalLink, Shield, Trash2 } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { api } from '../../lib/api'
import { apiExt } from '../../lib/api-ext'
import { formatContextTelemetry } from '../../lib/context-telemetry'
import { requestGovSubTab } from '../../lib/gov-deep-link'
import type { AppSettings, ThreadRecord } from '../../types'
import type { ComposerCapabilitiesProps } from './types'

const APPROVAL_OPTIONS: ReadonlyArray<{
  readonly value: NonNullable<AppSettings['approvalMode']>
  readonly label: string
  readonly desc: string
}> = [
  { value: 'smart-auto', label: '智能审批', desc: '高危动作弹窗确认' },
  { value: 'always-ask', label: '逐次确认', desc: '每次写操作/命令确认' },
  { value: 'full-trust', label: '全自动', desc: '仅拦截硬红线规则' },
]

export function ContextTelemetryChip(props: {
  readonly thread?: ThreadRecord
  readonly maxTaskTokens?: number | null
  readonly onSuggestHandoff?: () => void
}) {
  const info = formatContextTelemetry(props.thread?.tokens, props.maxTaskTokens)
  if (!info) return null
  if (!info.warn) {
    return (
      <span className="telemetry-chip mono tabular" data-testid="context-telemetry-chip" title={info.title}>
        {info.label}
      </span>
    )
  }
  return (
    <button
      type="button"
      className="pill pill-brass telemetry-chip-btn mono tabular"
      data-testid="context-telemetry-chip"
      title={info.title}
      onClick={props.onSuggestHandoff}
    >
      {info.label}
    </button>
  )
}

export function ComposerCapabilityMenu(props: {
  readonly capabilities: ComposerCapabilitiesProps
  readonly approvalMode?: AppSettings['approvalMode']
  readonly threadId?: string
  readonly onToast?: (msg: string) => void
}) {
  const [open, setOpen] = useState(false)
  const [busyKey, setBusyKey] = useState('')
  const wrapRef = useRef<HTMLDivElement | null>(null)
  const { capabilities } = props

  useEffect(() => {
    if (!open) return
    const onDoc = (e: MouseEvent) => { if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false) }
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false) }
    document.addEventListener('mousedown', onDoc)
    document.addEventListener('keydown', onKey)
    return () => { document.removeEventListener('mousedown', onDoc); document.removeEventListener('keydown', onKey) }
  }, [open])

  const mode = props.approvalMode ?? 'smart-auto'
  const modeLabel = APPROVAL_OPTIONS.find(o => o.value === mode)?.label ?? '智能审批'
  const visibleGrants = capabilities.grants.filter(g => g.scope === 'persistent' || !g.taskId || g.taskId === props.threadId)
  const enabledSkillCount = capabilities.skills.filter(s => s.enabled).length
  const enabledMcpCount = capabilities.mcpServers.filter(m => m.enabled).length
  const activeCount = visibleGrants.length + enabledSkillCount + enabledMcpCount

  const setApproval = async (next: NonNullable<AppSettings['approvalMode']>) => {
    if (busyKey || next === mode) return
    setBusyKey(`mode:${next}`)
    try {
      const updated = await api.patchSettings({ approvalMode: next })
      capabilities.onSettingsChange(updated)
      props.onToast?.(`审批档位已切为「${APPROVAL_OPTIONS.find(o => o.value === next)?.label ?? next}」`)
    } catch (e) { props.onToast?.(e instanceof Error ? e.message : String(e)) }
    finally { setBusyKey('') }
  }

  const toggleSkill = async (name: string, cur: boolean) => {
    if (busyKey) return
    setBusyKey(`skill:${name}`)
    try {
      await apiExt.setSkillEnabled(name, !cur)
      capabilities.onRefreshCapabilities()
      props.onToast?.(`Skill「${name}」已${cur ? '停用' : '启用'}`)
    } catch (e) { props.onToast?.(e instanceof Error ? e.message : String(e)) }
    finally { setBusyKey('') }
  }

  const toggleMcp = async (name: string, cur: boolean) => {
    if (busyKey) return
    setBusyKey(`mcp:${name}`)
    try {
      await apiExt.setMcpEnabled(name, !cur)
      capabilities.onRefreshCapabilities()
      props.onToast?.(`MCP「${name}」已${cur ? '停用' : '启用'}`)
    } catch (e) { props.onToast?.(e instanceof Error ? e.message : String(e)) }
    finally { setBusyKey('') }
  }

  const openDeep = (target: 'skills' | 'mcp') => {
    setOpen(false)
    if (target === 'skills') { requestGovSubTab({ tab: 'modules', sub: 'skills' }); capabilities.onOpenGov('modules') }
    else { requestGovSubTab({ tab: 'connectors', sub: 'mcp' }); capabilities.onOpenGov('connectors') }
  }

  return (
    <div ref={wrapRef} className="composer-pop-anchor">
      <button
        type="button"
        className={`composer-harness-btn${open ? ' is-open' : ''}`}
        data-testid="composer-cap-btn"
        aria-expanded={open}
        title="查看与切换审批档位、快捷授权、Skills 与 MCP"
        onClick={() => setOpen(v => !v)}
      >
        <Shield size={12} />
        <span className="composer-ctx-label">{modeLabel}{activeCount > 0 ? ` · ${activeCount}` : ''}</span>
        <ChevronDown size={11} />
      </button>

      {open && (
        <div className="composer-ctx-popover composer-cap-popover" role="dialog" aria-label="能力与审批微面板">
          <div className="composer-pop-head">审批档位（实时生效）</div>
          <div className="composer-cap-seg" role="radiogroup" aria-label="审批档位">
            {APPROVAL_OPTIONS.map(o => (
              <button
                key={o.value}
                type="button"
                role="radio"
                aria-checked={mode === o.value}
                data-testid={`cap-approval-${o.value}`}
                disabled={Boolean(busyKey)}
                title={o.desc}
                className={`btn btn-xs${mode === o.value ? ' btn-primary' : ' btn-ghost'}`}
                onClick={() => void setApproval(o.value)}
              >
                {o.label}
              </button>
            ))}
          </div>

          {visibleGrants.length > 0 && (
            <div className="composer-cap-section">
              <div className="composer-pop-head">已记住快捷授权 ({visibleGrants.length})</div>
              {visibleGrants.slice(0, 5).map(g => (
                <div key={g.id} className="composer-cap-item">
                  <span className="composer-pop-title" title={g.grantKey}>
                    <span className="mono">{g.toolName}</span>
                    <span className="muted">{g.label || g.scope}</span>
                  </span>
                  <button
                    type="button"
                    className="btn btn-ghost btn-xs"
                    data-testid={`cap-revoke-grant-${g.id}`}
                    disabled={Boolean(busyKey)}
                    onClick={() => void capabilities.onRevokeGrant(g.id)}
                  >
                    <Trash2 size={11} /> 撤销
                  </button>
                </div>
              ))}
            </div>
          )}

          <div className="composer-cap-section">
            <div className="composer-cap-head-row">
              <span className="composer-pop-head">Skills ({enabledSkillCount}/{capabilities.skills.length})</span>
              <button type="button" className="btn btn-ghost btn-xs" onClick={() => openDeep('skills')}>
                管理 <ExternalLink size={10} />
              </button>
            </div>
            {capabilities.skills.length === 0 ? (
              <div className="composer-cap-empty muted">暂未发现 Skill</div>
            ) : capabilities.skills.slice(0, 6).map(s => (
              <button
                key={`${s.source}:${s.dir}`}
                type="button"
                className="composer-pop-item"
                disabled={Boolean(busyKey)}
                onClick={() => void toggleSkill(s.name, s.enabled)}
              >
                <span className="composer-pop-title mono">{s.name}</span>
                <span className={`pill ${s.enabled ? 'pill-sage' : 'pill-slate'}`}>{s.enabled ? '已启用' : '停用'}</span>
              </button>
            ))}
          </div>

          <div className="composer-cap-section">
            <div className="composer-cap-head-row">
              <span className="composer-pop-head">MCP 服务 ({enabledMcpCount}/{capabilities.mcpServers.length})</span>
              <button type="button" className="btn btn-ghost btn-xs" onClick={() => openDeep('mcp')}>
                管理 <ExternalLink size={10} />
              </button>
            </div>
            {capabilities.mcpServers.length === 0 ? (
              <div className="composer-cap-empty muted">暂未挂载 MCP 服务</div>
            ) : capabilities.mcpServers.slice(0, 6).map(m => (
              <button
                key={m.name}
                type="button"
                className="composer-pop-item"
                disabled={Boolean(busyKey)}
                onClick={() => void toggleMcp(m.name, m.enabled)}
              >
                <span className="composer-pop-title mono">{m.name}</span>
                <span className={`pill ${m.enabled ? 'pill-sage' : 'pill-slate'}`}>{m.enabled ? '已启用' : '停用'}</span>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}
