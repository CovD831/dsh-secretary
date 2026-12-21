/** 对话流行内「待启用工作流草稿」轻卡：打通总秘起草工作流后的一键启用与编辑入口。 */
import { Check, SlidersHorizontal, Workflow, X } from 'lucide-react'
import { useState } from 'react'
import { api } from '../../lib/api'
import { listPendingAgentDraftWorkflows } from '../../lib/calm-surface'
import type { WorkflowRecipe } from '../../types'

export interface WorkflowDraftBannerProps {
  readonly workflows: readonly WorkflowRecipe[]
  readonly onEnabled?: (recipe: WorkflowRecipe) => void
  readonly onOpenRecipe?: (recipe: WorkflowRecipe) => void
  readonly onToast?: (msg: string) => void
}

function draftKey(r: WorkflowRecipe): string {
  return `${r.id}:${r.name}:${r.steps.length}:${r.description}`
}

export function WorkflowDraftBanner(props: WorkflowDraftBannerProps) {
  const [dismissed, setDismissed] = useState<Record<string, boolean>>({})
  const [busyId, setBusyId] = useState<string | null>(null)

  const pending = listPendingAgentDraftWorkflows(props.workflows).filter(r => !dismissed[draftKey(r)])
  if (pending.length === 0) return null

  const visible = pending.slice(0, 2)
  const extraCount = pending.length - visible.length

  const handleEnable = async (r: WorkflowRecipe) => {
    setBusyId(r.id)
    try {
      const updated = await api.setWorkflowEnabled(r.id, true)
      props.onEnabled?.(updated)
      props.onToast?.(`已启用工作流 /${r.id}，可在输入框输入 /${r.id} 调用`)
    } catch (e) {
      props.onToast?.(e instanceof Error ? e.message : String(e))
    } finally {
      setBusyId(null)
    }
  }

  return (
    <div className="inline-stage-stack" aria-label="待启用工作流草稿">
      {visible.map(r => {
        const stepSummary = r.steps.map(s => String(s.label ?? s.id ?? '')).filter(Boolean).join(' → ')
        return (
          <section key={r.id} className="inline-stage-card is-warn" data-testid={`workflow-draft-card-${r.id}`}>
            <div className="inline-stage-head">
              <div className="topbar-group">
                <span className="pill pill-brass"><Workflow size={11} /> 待启用工作流</span>
                <strong>{r.name}</strong>
                <span className="mono muted">/{r.id}</span>
              </div>
              <div className="inline-stage-actions">
                <button
                  type="button"
                  className="btn btn-primary btn-xs"
                  data-testid={`workflow-draft-enable-${r.id}`}
                  disabled={busyId === r.id}
                  onClick={() => void handleEnable(r)}
                >
                  <Check size={12} /> {busyId === r.id ? '启用中…' : '启用配方'}
                </button>
                {props.onOpenRecipe && (
                  <button type="button" className="btn btn-ghost btn-xs" onClick={() => props.onOpenRecipe?.(r)}>
                    <SlidersHorizontal size={12} /> 查看编辑
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn-ghost btn-xs"
                  aria-label={`收起工作流草稿 ${r.id}`}
                  onClick={() => setDismissed(prev => ({ ...prev, [draftKey(r)]: true }))}
                >
                  <X size={12} />
                </button>
              </div>
            </div>
            <div className="inline-stage-sub">
              {r.description ? <span>{r.description}</span> : null}
              {stepSummary ? <span className="mono muted">{` · 共 ${r.steps.length} 步：${stepSummary}`}</span> : null}
            </div>
          </section>
        )
      })}
      {extraCount > 0 && props.onOpenRecipe && (
        <button type="button" className="btn btn-ghost btn-xs" onClick={() => props.onOpenRecipe?.(pending[2]!)}>
          还有 {extraCount} 个待启用工作流草稿，点击查看全部
        </button>
      )}
    </div>
  )
}
