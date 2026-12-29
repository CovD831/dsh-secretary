import { ChevronRight } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { api } from '../../lib/api'
import { govApi } from '../../lib/api-gov'
import { requestGovSection, type GovSectionId } from '../../lib/gov-deep-link'
import type { AppSettings, HarnessProbe, ProviderSummary, RoleModelsConfig, RoleModelTarget, RoutingPoolSummary } from '../../types'
import { ModelPickerPopover } from '../model-picker/ModelPickerPopover'
import { ModelCatalogSection } from './ModelCatalogSection'
import { RoutingPoolsSection } from './RoutingPoolsSection'
import { RoutingProvidersSection } from './RoutingProvidersSection'
import { SegmentedControl, type SegmentedOption } from './SegmentedControl'
import { SettingsCompactionPanel } from './SettingsCompactionPanel'
import { SubagentRoutingSection } from './SubagentRoutingSection'

const THINKING_OPTIONS: readonly SegmentedOption<string>[] = [
  { value: '', label: '默认' }, { value: 'off', label: 'off' }, { value: 'minimal', label: 'minimal' },
  { value: 'low', label: 'low' }, { value: 'medium', label: 'medium' }, { value: 'high', label: 'high' }, { value: 'xhigh', label: 'xhigh' },
]
const ROLES = [
  ['secretary', '秘书主会话'],
  ['fastWorker', '只读检索工位'],
  ['codingWorker', '编码重轨工位'],
  ['reviewer', '独立审核'],
  ['dreamer', '记忆整理'],
] as const

function parseRolePair(raw: string): RoleModelTarget | undefined {
  const i = raw.indexOf('::')
  return i > 0 && i + 2 < raw.length ? { provider: raw.slice(0, i), model: raw.slice(i + 2) } : undefined
}

function initRoleMap(models: RoleModelsConfig | undefined, pick: (m: NonNullable<RoleModelsConfig[keyof RoleModelsConfig]>) => string): Record<string, string> {
  const init: Record<string, string> = {}
  for (const [k] of ROLES) {
    const cur = models?.[k]
    init[k] = cur ? pick(cur) : ''
  }
  return init
}

function buildModelsPayload(
  roleModels: Record<string, string>,
  roleFallbacks: Record<string, string>,
  roleThinking: Record<string, string>,
): Record<string, { provider: string; model: string; thinkingLevel?: string; fallback?: RoleModelTarget } | null> {
  const models: Record<string, { provider: string; model: string; thinkingLevel?: string; fallback?: RoleModelTarget } | null> = {}
  for (const [k] of ROLES) {
    const primary = parseRolePair(roleModels[k] ?? '')
    if (!primary) { models[k] = null; continue }
    const fb = parseRolePair(roleFallbacks[k] ?? '')
    const thinking = roleThinking[k]?.trim()
    models[k] = {
      ...primary,
      ...(thinking ? { thinkingLevel: thinking } : {}),
      ...(fb && `${fb.provider}::${fb.model}` !== roleModels[k] ? { fallback: fb } : {}),
    }
  }
  return models
}

export function SettingsRoutingPanel(props: {
  readonly settings: AppSettings
  readonly providers: readonly ProviderSummary[]
  readonly harnesses: readonly HarnessProbe[]
  readonly expandCompaction?: boolean
  readonly onNavigate?: (section: GovSectionId, highlightSettingId?: string) => void
  readonly onMessage: (msg: string) => void
  readonly onRefresh: () => void
}) {
  const incomingModels = props.settings.models as RoleModelsConfig | undefined
  const [pools, setPools] = useState<readonly RoutingPoolSummary[]>([])
  const [roleModels, setRoleModels] = useState<Record<string, string>>(() => initRoleMap(incomingModels, c => `${c.provider}::${c.model}`))
  const [roleFallbacks, setRoleFallbacks] = useState<Record<string, string>>(() => initRoleMap(incomingModels, c => c.fallback ? `${c.fallback.provider}::${c.fallback.model}` : ''))
  const [roleThinking, setRoleThinking] = useState<Record<string, string>>(() => initRoleMap(incomingModels, c => c.thinkingLevel ?? ''))
  const [expandedFallbacks, setExpandedFallbacks] = useState<Record<string, boolean>>({})
  const [compactionOpen, setCompactionOpen] = useState(Boolean(props.expandCompaction))
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (props.expandCompaction) setCompactionOpen(true)
  }, [props.expandCompaction])

  useEffect(() => {
    void govApi.listRoutingPools().then(list => setPools(Array.isArray(list) ? list : [])).catch(() => undefined)
  }, [])

  useEffect(() => {
    setRoleModels(initRoleMap(incomingModels, c => `${c.provider}::${c.model}`))
    setRoleFallbacks(initRoleMap(incomingModels, c => c.fallback ? `${c.fallback.provider}::${c.fallback.model}` : ''))
    setRoleThinking(initRoleMap(incomingModels, c => c.thinkingLevel ?? ''))
  }, [incomingModels])

  const safePools: readonly RoutingPoolSummary[] = Array.isArray(pools) ? pools : []
  const briefingLabel = props.settings.briefingMode === 'receipt' ? '仅在右侧工坊与交付条展示回执' : '总秘主动大白话汇报'

  const commitModels = useCallback(async (
    nextModels: Record<string, string>,
    nextFallbacks: Record<string, string>,
    nextThinking: Record<string, string>,
    notice: string,
  ) => {
    const prev = { m: roleModels, f: roleFallbacks, t: roleThinking }
    setRoleModels(nextModels); setRoleFallbacks(nextFallbacks); setRoleThinking(nextThinking); setSaving(true)
    try {
      await api.patchSettings({ models: buildModelsPayload(nextModels, nextFallbacks, nextThinking) })
      props.onMessage(notice); props.onRefresh()
    } catch (e) {
      setRoleModels(prev.m); setRoleFallbacks(prev.f); setRoleThinking(prev.t)
      props.onMessage(e instanceof Error ? e.message : String(e))
    } finally { setSaving(false) }
  }, [props, roleFallbacks, roleModels, roleThinking])

  const jumpToGov = (section: GovSectionId, settingId?: string) => {
    if (props.onNavigate) {
      props.onNavigate(section, settingId)
      return
    }
    const navBtn = document.querySelector<HTMLButtonElement>(`[data-testid="gov-nav-${section}"]`)
    if (navBtn) {
      navBtn.click()
      if (settingId) {
        window.requestAnimationFrame(() => {
          const row = document.querySelector<HTMLElement>(`[data-setting-id="${settingId}"]`)
          row?.scrollIntoView?.({ block: 'center' })
          row?.classList.add('is-search-hit')
          window.setTimeout(() => row?.classList.remove('is-search-hit'), 2000)
        })
      }
      return
    }
    requestGovSection(section, settingId)
  }

  return (
    <div className="gov-section">
      <ModelCatalogSection providers={props.providers} harnesses={props.harnesses} />
      <SubagentRoutingSection settings={props.settings} onMessage={props.onMessage} onRefresh={props.onRefresh} />
      <section className="gov-section">
        <div className="gov-section-head">
          <h3 className="gov-section-title">角色模型路由</h3>
          <span className="gov-row-sub">更改即刻自动生效</span>
        </div>

        <div className="gov-row-sub">
          <button type="button" className="btn btn-ghost btn-xs" onClick={() => jumpToGov('permissions', 'permissions-default-policy')}>
            前往「权限」设置审批与熔断
          </button>
          {' · '}子任务完工汇报方式（当前：{briefingLabel}）{' '}
          <button type="button" className="btn btn-ghost btn-xs" onClick={() => jumpToGov('general', 'interaction-briefing')}>
            前往「通用」设置
          </button>
        </div>

        <div className="gov-role-list" data-setting-id="routing-thinking">
          {ROLES.map(([key, label]) => {
            const primary = roleModels[key] ?? ''
            const fallback = roleFallbacks[key] ?? ''
            const showFallback = Boolean(fallback) || Boolean(expandedFallbacks[key])
            return (
              <div key={key} className="gov-role-card">
                <div className="gov-role-head">
                  <span className="gov-role-title">{label}</span>
                  <ModelPickerPopover
                    testId={`role-model-${key}`}
                    ariaLabel={`${label}主模型`}
                    providers={props.providers}
                    pools={safePools}
                    emptyLabel="自动回退"
                    disabled={saving}
                    value={primary}
                    onChange={val => {
                      const nextModels = { ...roleModels, [key]: val }
                      const clearFb = !val || roleFallbacks[key] === val
                      const nextFallbacks = clearFb ? { ...roleFallbacks, [key]: '' } : roleFallbacks
                      if (clearFb) setExpandedFallbacks(prev => ({ ...prev, [key]: false }))
                      void commitModels(nextModels, nextFallbacks, roleThinking, `已更新${label}主模型`)
                    }}
                  />
                </div>
                <div className="gov-role-controls">
                  <span className="field-label">思考深度</span>
                  <SegmentedControl
                    size="xs"
                    testId={`role-thinking-${key}`}
                    ariaLabel={`${label}思考深度`}
                    disabled={!primary || saving}
                    options={THINKING_OPTIONS}
                    value={primary ? (roleThinking[key] ?? '') : ''}
                    onChange={lv => {
                      const nextThinking = { ...roleThinking, [key]: lv }
                      void commitModels(roleModels, roleFallbacks, nextThinking, `已更新${label}思考深度`)
                    }}
                  />
                </div>
                <div className="gov-role-fallback-row">
                  {!showFallback ? (
                    <button type="button" className="btn btn-ghost btn-xs" data-testid={`role-add-fallback-${key}`}
                      disabled={!primary} onClick={() => setExpandedFallbacks(prev => ({ ...prev, [key]: true }))}>
                      + 设置异常备用模型
                    </button>
                  ) : (
                    <>
                      <span className="field-label">异常备用</span>
                      <ModelPickerPopover testId={`role-fallback-${key}`} ariaLabel={`${label}异常备用模型`}
                        providers={props.providers} pools={safePools} emptyLabel="不设备用"
                        excludeValue={primary} disabled={!primary || saving} value={primary ? fallback : ''}
                        onChange={val => void commitModels(roleModels, { ...roleFallbacks, [key]: val }, roleThinking, `已更新${label}异常备用模型`)} />
                    </>
                  )}
                </div>
              </div>
            )
          })}
        </div>
        <span className="gov-row-sub">注：异常备用模型仅在默认角色主模型（或路由池全成员）不可用时于首包前触发；用户在工位显式指定的模型绝不代换。</span>
      </section>

      <RoutingProvidersSection providers={props.providers} onMessage={props.onMessage} onRefresh={props.onRefresh} />
      <RoutingPoolsSection providers={props.providers} onMessage={props.onMessage} onPoolsChange={setPools} onRefresh={props.onRefresh} />

      <details className="gov-details" open={compactionOpen} onToggle={e => setCompactionOpen((e.currentTarget as HTMLDetailsElement).open)}>
        <summary>上下文自动压缩与独立复核策略</summary>
        <div className="gov-details-body">
          <SettingsCompactionPanel settings={props.settings} providers={props.providers} harnesses={props.harnesses} onMessage={props.onMessage} onRefresh={props.onRefresh} />
        </div>
      </details>

      <section className="gov-section">
        <div className="gov-pref-list">
          <button type="button" className="gov-nav-item" data-testid="routing-drill-harnesses" onClick={() => jumpToGov('harnesses')}>
            <span className="gov-nav-item-label">原生执行器与能力矩阵</span>
            <ChevronRight size={14} aria-hidden="true" />
          </button>
        </div>
      </section>
    </div>
  )
}
