import { RotateCcw, Save } from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { api } from '../../lib/api'
import { govApi } from '../../lib/api-gov'
import { requestGovSection } from '../../lib/gov-deep-link'
import type { AppSettings, HarnessProbe, ProviderSummary, RoleModelsConfig, RoleModelTarget, RoutingPoolSummary } from '../../types'
import { ModelPickerPopover } from '../model-picker/ModelPickerPopover'
import { RoutingPoolsSection } from './RoutingPoolsSection'
import { RoutingProvidersSection } from './RoutingProvidersSection'
import { SegmentedControl, type SegmentedOption } from './SegmentedControl'

const THINKING_OPTIONS: readonly SegmentedOption<string>[] = [
  { value: '', label: '默认' }, { value: 'off', label: 'off' }, { value: 'minimal', label: 'minimal' },
  { value: 'low', label: 'low' }, { value: 'medium', label: 'medium' }, { value: 'high', label: 'high' }, { value: 'xhigh', label: 'xhigh' },
]
const APPROVAL_OPTIONS: ReadonlyArray<readonly [NonNullable<AppSettings['approvalMode']>, string, string]> = [
  ['always-ask', '逐次确认', '写文件与执行命令前每次弹窗确认'],
  ['smart-auto', '智能审批', '常规读写放行，高风险命令与越界动作触发审批'],
  ['full-trust', '全自动', '全自动执行，仅确定性安全硬红线做事前拦截'],
]
const APPROVAL_SEG_OPTIONS: readonly SegmentedOption<NonNullable<AppSettings['approvalMode']>>[] =
  APPROVAL_OPTIONS.map(([value, label]) => ({ value, label }))
const ROLES = [
  ['secretary', '秘书主会话 (大脑)'],
  ['fastWorker', '只读轻轨 (查文献/检索)'],
  ['codingWorker', '编码重轨 Worker'],
  ['reviewer', '独立审核 Reviewer'],
  ['dreamer', '记忆做梦 Dreamer'],
] as const

interface RoutingSnapshot {
  readonly approvalMode: NonNullable<AppSettings['approvalMode']>
  readonly maxTaskTokens: string
  readonly roleModels: Record<string, string>
  readonly roleFallbacks: Record<string, string>
  readonly roleThinking: Record<string, string>
}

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

function snapshotFromSettings(settings: AppSettings): RoutingSnapshot {
  const models = settings.models as RoleModelsConfig | undefined
  return {
    approvalMode: settings.approvalMode ?? 'smart-auto',
    maxTaskTokens: settings.maxTaskTokens ? String(settings.maxTaskTokens) : '',
    roleModels: initRoleMap(models, c => `${c.provider}::${c.model}`),
    roleFallbacks: initRoleMap(models, c => c.fallback ? `${c.fallback.provider}::${c.fallback.model}` : ''),
    roleThinking: initRoleMap(models, c => c.thinkingLevel ?? ''),
  }
}

function serializeSnap(s: RoutingSnapshot): string {
  return JSON.stringify([
    s.approvalMode, s.maxTaskTokens.trim(),
    ROLES.map(([k]) => [s.roleModels[k] ?? '', s.roleFallbacks[k] ?? '', s.roleThinking[k] ?? '']),
  ])
}

export function SettingsRoutingPanel(props: {
  readonly settings: AppSettings
  readonly providers: readonly ProviderSummary[]
  readonly harnesses: readonly HarnessProbe[]
  readonly onMessage: (msg: string) => void
  readonly onRefresh: () => void
}) {
  const [pools, setPools] = useState<readonly RoutingPoolSummary[]>([])
  const [baseline, setBaseline] = useState<RoutingSnapshot>(() => snapshotFromSettings(props.settings))
  const [approvalMode, setApprovalMode] = useState<NonNullable<AppSettings['approvalMode']>>(baseline.approvalMode)
  const [maxTaskTokens, setMaxTaskTokens] = useState(baseline.maxTaskTokens)
  const [roleModels, setRoleModels] = useState<Record<string, string>>(baseline.roleModels)
  const [roleFallbacks, setRoleFallbacks] = useState<Record<string, string>>(baseline.roleFallbacks)
  const [roleThinking, setRoleThinking] = useState<Record<string, string>>(baseline.roleThinking)
  const [expandedFallbacks, setExpandedFallbacks] = useState<Record<string, boolean>>({})

  useEffect(() => {
    void govApi.listRoutingPools().then(list => setPools(Array.isArray(list) ? list : [])).catch(() => undefined)
  }, [])

  const applySnapshot = useCallback((snap: RoutingSnapshot) => {
    setBaseline(snap)
    setApprovalMode(snap.approvalMode)
    setMaxTaskTokens(snap.maxTaskTokens)
    setRoleModels({ ...snap.roleModels })
    setRoleFallbacks({ ...snap.roleFallbacks })
    setRoleThinking({ ...snap.roleThinking })
  }, [])

  const currentSnap: RoutingSnapshot = useMemo(() => ({
    approvalMode, maxTaskTokens, roleModels, roleFallbacks, roleThinking,
  }), [approvalMode, maxTaskTokens, roleModels, roleFallbacks, roleThinking])

  const isDirty = serializeSnap(currentSnap) !== serializeSnap(baseline)
  const incomingSnap = useMemo(() => snapshotFromSettings(props.settings), [props.settings])
  const incomingKey = serializeSnap(incomingSnap)
  useEffect(() => {
    if (!isDirty && incomingKey !== serializeSnap(baseline)) applySnapshot(incomingSnap)
  }, [applySnapshot, baseline, incomingKey, incomingSnap, isDirty])
  const safePools: readonly RoutingPoolSummary[] = Array.isArray(pools) ? pools : []
  const approvalHint = APPROVAL_OPTIONS.find(([id]) => id === approvalMode)?.[2] ?? ''
  const briefingLabel = props.settings.briefingMode === 'receipt' ? '仅在右侧工坊与交付条展示回执' : '总秘主动大白话汇报'

  const saveRoles = useCallback(async () => {
    const models: Record<string, { provider: string; model: string; thinkingLevel?: string; fallback?: RoleModelTarget }> = {}
    for (const [k] of ROLES) {
      const primary = parseRolePair(roleModels[k] ?? '')
      if (!primary) continue
      const fb = parseRolePair(roleFallbacks[k] ?? '')
      const thinking = roleThinking[k]?.trim()
      models[k] = {
        ...primary,
        ...(thinking ? { thinkingLevel: thinking } : {}),
        ...(fb && `${fb.provider}::${fb.model}` !== roleModels[k] ? { fallback: fb } : {}),
      }
    }
    const parsedMax = Number(maxTaskTokens)
    const cleanMax = maxTaskTokens.trim() && Number.isFinite(parsedMax) && parsedMax > 0 ? Math.floor(parsedMax) : null
    try {
      await api.patchSettings({ approvalMode, models, maxTaskTokens: cleanMax })
      setBaseline({
        approvalMode,
        maxTaskTokens: cleanMax ? String(cleanMax) : '',
        roleModels: { ...roleModels },
        roleFallbacks: { ...roleFallbacks },
        roleThinking: { ...roleThinking },
      })
      props.onMessage('已保存角色模型路由与审批档位')
      props.onRefresh()
    } catch (e) { props.onMessage(e instanceof Error ? e.message : String(e)) }
  }, [approvalMode, maxTaskTokens, props, roleFallbacks, roleModels, roleThinking])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's' && isDirty) {
        e.preventDefault()
        void saveRoles()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [isDirty, saveRoles])

  const jumpToGov = (section: 'interaction' | 'permissions', settingId: string) => {
    const navBtn = document.querySelector<HTMLButtonElement>(`[data-testid="gov-nav-${section}"]`)
    if (navBtn) {
      navBtn.click()
      window.requestAnimationFrame(() => {
        const row = document.querySelector<HTMLElement>(`[data-setting-id="${settingId}"]`)
        row?.scrollIntoView?.({ block: 'center' })
        row?.classList.add('is-search-hit')
        window.setTimeout(() => row?.classList.remove('is-search-hit'), 2000)
      })
      return
    }
    requestGovSection(section, settingId)
  }

  return (
    <div className="gov-section">
      <section className="gov-section">
        <div className="gov-section-head">
          <h3 className="gov-section-title">内置引擎角色模型与审批档位</h3>
          <div className="topbar-group">
            {isDirty && <span className="pill pill-brass" data-testid="routing-dirty-pill">有未保存更改</span>}
            {isDirty && (
              <button type="button" className="btn btn-ghost btn-xs" data-testid="routing-discard" onClick={() => { applySnapshot(baseline); setExpandedFallbacks({}) }}>
                <RotateCcw size={12} /> 放弃修改
              </button>
            )}
            <button type="button" className="btn btn-primary btn-xs" onClick={() => void saveRoles()}>
              <Save size={12} /> 保存路由
            </button>
          </div>
        </div>

        <div className="field-row" data-setting-id="routing-approval">
          <div className="field">
            <span className="field-label">全局审批档位</span>
            <SegmentedControl
              testId="routing-approval"
              ariaLabel="全局审批档位"
              options={APPROVAL_SEG_OPTIONS}
              value={approvalMode}
              onChange={setApprovalMode}
            />
            <span className="gov-row-sub">{approvalHint}</span>
          </div>
          <label className="field">
            <span className="field-label">单任务 Token 熔断上限</span>
            <input className="input mono" type="number" value={maxTaskTokens} onChange={e => setMaxTaskTokens(e.target.value)} placeholder="留空不限，如 120000" />
          </label>
        </div>

        <div className="gov-row-sub">
          <button type="button" className="btn btn-ghost btn-xs" onClick={() => jumpToGov('permissions', 'permissions-surfaces')}>
            前往「权限」管理已记住授权
          </button>
          {' · '}子任务完工汇报方式（当前：{briefingLabel}）{' '}
          <button type="button" className="btn btn-ghost btn-xs" onClick={() => jumpToGov('interaction', 'interaction-briefing')}>
            前往「对话与输入」设置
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
                    value={primary}
                    onChange={val => {
                      setRoleModels(prev => ({ ...prev, [key]: val }))
                      if (!val || roleFallbacks[key] === val) {
                        setRoleFallbacks(prev => ({ ...prev, [key]: '' }))
                        setExpandedFallbacks(prev => ({ ...prev, [key]: false }))
                      }
                    }}
                  />
                </div>
                <div className="gov-role-controls">
                  <span className="field-label">思考深度</span>
                  <SegmentedControl
                    size="xs"
                    testId={`role-thinking-${key}`}
                    ariaLabel={`${label}思考深度`}
                    disabled={!primary}
                    options={THINKING_OPTIONS}
                    value={primary ? (roleThinking[key] ?? '') : ''}
                    onChange={lv => setRoleThinking(prev => ({ ...prev, [key]: lv }))}
                  />
                </div>
                <div className="gov-role-fallback-row">
                  {!showFallback ? (
                    <button
                      type="button"
                      className="btn btn-ghost btn-xs"
                      data-testid={`role-add-fallback-${key}`}
                      disabled={!primary}
                      onClick={() => setExpandedFallbacks(prev => ({ ...prev, [key]: true }))}
                    >
                      + 设置异常备用模型
                    </button>
                  ) : (
                    <>
                      <span className="field-label">异常备用</span>
                      <ModelPickerPopover
                        testId={`role-fallback-${key}`}
                        ariaLabel={`${label}异常备用模型`}
                        providers={props.providers}
                        pools={safePools}
                        emptyLabel="不设备用"
                        excludeValue={primary}
                        disabled={!primary}
                        value={primary ? fallback : ''}
                        onChange={val => setRoleFallbacks(prev => ({ ...prev, [key]: val }))}
                      />
                    </>
                  )}
                </div>
              </div>
            )
          })}
        </div>
        <span className="gov-row-sub">注：异常备用模型仅在默认角色主模型（或路由池全成员）不可用时于首包前触发；用户在工位/任务显式指定的模型绝不代换。</span>
      </section>

      <RoutingProvidersSection providers={props.providers} onMessage={props.onMessage} onRefresh={props.onRefresh} />
      <RoutingPoolsSection providers={props.providers} onMessage={props.onMessage} onPoolsChange={setPools} onRefresh={props.onRefresh} />
    </div>
  )
}
