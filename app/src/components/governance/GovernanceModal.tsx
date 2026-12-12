/** 治理与配置弹窗：工作流配方（Recipes）、护栏规则（Deposit）、外部连接器、长期记忆（M1–M6）与模型/工位设置。 */
import { BookOpen, KeyRound, Settings as SettingsIcon, Shield, Sparkles, Workflow, X } from 'lucide-react'
import { useEffect, useState } from 'react'
import { api, type MemoryEntryView } from '../../lib/api'
import type { AppSettings, HarnessProbe, ProviderSummary, WorkflowRecipe } from '../../types'
import { ConnectorsTab } from './ConnectorsTab'
import { SettingsTab } from './SettingsTab'
import { WorkflowRecipesTab } from './WorkflowRecipesTab'

export type GovTabId = 'recipes' | 'modules' | 'connectors' | 'memory' | 'settings'

export function GovernanceModal(props: {
  readonly initialTab: GovTabId
  readonly settings: AppSettings
  readonly providers: readonly ProviderSummary[]
  readonly harnesses: readonly HarnessProbe[]
  readonly workflows: readonly WorkflowRecipe[]
  readonly draftRecipe?: WorkflowRecipe | null
  readonly onConsumeDraft: () => void
  readonly onStartedWorkflow: () => void
  readonly onClose: () => void
  readonly onRefresh: () => void
}) {
  const [tab, setTab] = useState<GovTabId>(props.initialTab)
  const [modules, setModules] = useState<Array<{ id: string; name: string; kind: string; stage: string; description?: string }>>([])
  const [memoryPages, setMemoryPages] = useState<MemoryEntryView[]>([])
  const [recallQ, setRecallQ] = useState('')
  const [recallRes, setRecallRes] = useState<MemoryEntryView[]>([])
  const [msg, setMsg] = useState('')

  useEffect(() => {
    setMsg('')
    if (tab === 'modules') void api.listModules().then(setModules).catch(() => undefined)
    if (tab === 'memory') void api.listMemory().then(setMemoryPages).catch(() => undefined)
  }, [tab])

  return (
    <div className="modal-backdrop" onClick={props.onClose}>
      <div className="modal-card is-wide" onClick={e => e.stopPropagation()} role="dialog" aria-modal="true" aria-label="治理与配置">
        <div className="modal-head">
          <div className="dock-tabs">
            <button type="button" className={`btn btn-ghost btn-sm${tab === 'recipes' ? ' is-active' : ''}`} onClick={() => setTab('recipes')}>
              <Workflow size={14} /> 工作流配方
            </button>
            <button type="button" className={`btn btn-ghost btn-sm${tab === 'modules' ? ' is-active' : ''}`} onClick={() => setTab('modules')}>
              <Shield size={14} /> 护栏规则
            </button>
            <button type="button" className={`btn btn-ghost btn-sm${tab === 'connectors' ? ' is-active' : ''}`} onClick={() => setTab('connectors')}>
              <KeyRound size={14} /> 连接器
            </button>
            <button type="button" className={`btn btn-ghost btn-sm${tab === 'memory' ? ' is-active' : ''}`} onClick={() => setTab('memory')}>
              <BookOpen size={14} /> 长期记忆
            </button>
            <button type="button" className={`btn btn-ghost btn-sm${tab === 'settings' ? ' is-active' : ''}`} onClick={() => setTab('settings')}>
              <SettingsIcon size={14} /> 模型与工位
            </button>
          </div>
          <button type="button" className="btn btn-ghost btn-xs" onClick={props.onClose}><X size={15} /></button>
        </div>

        <div className="modal-body">
          {msg && <div className="banner-info">{msg}</div>}

          {tab === 'recipes' && (
            <WorkflowRecipesTab
              recipes={props.workflows}
              workspaces={props.settings.workspaces}
              initialDraft={props.draftRecipe}
              onMessage={setMsg}
              onRefresh={props.onRefresh}
              onStartedRun={() => { props.onClose(); props.onStartedWorkflow() }}
              onConsumeDraft={props.onConsumeDraft}
            />
          )}

          {tab === 'modules' && (
            <div className="gov-list">
              {modules.length === 0 ? <div className="muted">暂无已加载护栏规则模块。</div> : modules.map(m => (
                <div key={m.id} className="gov-row">
                  <div className="gov-row-main">
                    <span className="gov-row-title">{m.name} <span className="pill mono">{m.kind}</span></span>
                    <span className="gov-row-sub">{m.description ?? m.id}</span>
                  </div>
                  <select
                    className="select select-sm"
                    value={m.stage}
                    onChange={e => {
                      const nextStage = e.target.value
                      void api.setModuleStage(m.id, nextStage).then(() => api.listModules().then(setModules))
                    }}
                  >
                    <option value="enforce">enforce</option>
                    <option value="active">active</option>
                    <option value="observe">observe</option>
                    <option value="shadow">shadow</option>
                    <option value="disabled">disabled</option>
                  </select>
                </div>
              ))}
            </div>
          )}

          {tab === 'connectors' && <ConnectorsTab onMessage={setMsg} />}

          {tab === 'memory' && (
            <>
              <div className="topbar-group">
                <input className="input" value={recallQ} onChange={e => setRecallQ(e.target.value)} placeholder="检索 M1–M6 长期记忆…" onKeyDown={e => { if (e.key === 'Enter' && recallQ.trim()) void api.recallMemory(recallQ.trim()).then(setRecallRes).catch(err => setMsg(err instanceof Error ? err.message : String(err))) }} />
                <button type="button" className="btn btn-sm" onClick={() => { if (recallQ.trim()) void api.recallMemory(recallQ.trim()).then(setRecallRes).catch(err => setMsg(err instanceof Error ? err.message : String(err))) }}>检索</button>
                <button type="button" className="btn btn-primary btn-sm" onClick={() => void api.triggerDream().then(r => setMsg(r.reason ?? '已触发记忆巩固')).catch(err => setMsg(err instanceof Error ? err.message : String(err)))}>
                  <Sparkles size={13} /> 立即巩固
                </button>
              </div>
              {recallRes.length > 0 && (
                <div className="gov-list">
                  {recallRes.map(r => (
                    <div key={r.id} className="gov-row">
                      <div className="gov-row-main">
                        <span className="gov-row-title"><span className="pill">{r.layer}</span> {r.statement}</span>
                        <span className="gov-row-sub mono">{r.pagePath ?? r.id}</span>
                      </div>
                    </div>
                  ))}
                </div>
              )}
              <div className="gov-list">
                {memoryPages.length === 0 ? <div className="muted">暂无长期记忆条目（对话与做梦巩固后自动沉淀）。</div> : memoryPages.map(p => (
                  <div key={p.id} className="gov-row">
                    <div className="gov-row-main">
                      <span className="gov-row-title"><span className="pill">{p.layer}</span> {p.statement}</span>
                      <span className="gov-row-sub mono">{p.pagePath ?? p.id}</span>
                    </div>
                  </div>
                ))}
              </div>
            </>
          )}

          {tab === 'settings' && (
            <SettingsTab
              settings={props.settings}
              providers={props.providers}
              harnesses={props.harnesses}
              onMessage={setMsg}
              onRefresh={props.onRefresh}
            />
          )}
        </div>
      </div>
    </div>
  )
}
