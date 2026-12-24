/** 上下文自动压缩与独立审查/顾问策略子面板。 */
import { RotateCcw, Save } from 'lucide-react'
import { useEffect, useMemo, useState, type KeyboardEvent } from 'react'
import { api } from '../../lib/api'
import type { AppSettings, CompactionConfig, HarnessProbe, ProviderSummary, ReviewSettings, RoleModelsConfig } from '../../types'
import { harnessDisplayName } from '../HarnessIcon'
import { SegmentedControl, type SegmentedOption } from './SegmentedControl'

const MIN_COMPACTION_TOKENS = 1024
const MAX_COMPACTION_TOKENS = 200_000

const CACHE_OPTIONS: readonly SegmentedOption<NonNullable<CompactionConfig['cacheWarming']>>[] = [
  { value: 'off', label: '关闭', title: 'off · 关闭缓存保活' },
  { value: 'streaming', label: '流式保活', title: 'streaming · 流式输出期间保活 Prompt Cache' },
  { value: 'idle', label: '空闲预热', title: 'idle · 会话空闲时预热保持缓存温度' },
]
const DELIVERY_OPTIONS: readonly SegmentedOption<NonNullable<ReviewSettings['deliveryMode']>>[] = [
  { value: 'auto', label: '自动分级', title: '按改动风险自动分级复核（推荐）' },
  { value: 'always', label: '每次必审', title: '每次代码改动均触发独立复核' },
  { value: 'off', label: '关闭 LLM 复核', title: '仅执行零 Token 确定性护栏' },
]
const ADVISOR_OPTIONS: readonly SegmentedOption<NonNullable<ReviewSettings['advisorMode']>>[] = [
  { value: 'off', label: '关闭', title: '关闭顾问介入' },
  { value: 'on-demand', label: '按需呼叫', title: '按需呼叫独立顾问审阅' },
  { value: 'pre-delivery', label: '交付前强审', title: '中高风险交付前强制顾问复核' },
]

interface CompactionDraft {
  enabled: boolean
  reserveTokens: string
  keepRecentTokens: string
  cacheWarming: NonNullable<CompactionConfig['cacheWarming']>
  deliveryMode: NonNullable<ReviewSettings['deliveryMode']>
  advisorMode: NonNullable<ReviewSettings['advisorMode']>
}

const draftFromSettings = (s: AppSettings): CompactionDraft => ({
  enabled: s.compaction?.enabled !== false,
  reserveTokens: s.compaction?.reserveTokens ? String(s.compaction.reserveTokens) : '',
  keepRecentTokens: s.compaction?.keepRecentTokens ? String(s.compaction.keepRecentTokens) : '',
  cacheWarming: s.compaction?.cacheWarming ?? 'off',
  deliveryMode: s.review?.deliveryMode ?? 'auto',
  advisorMode: s.review?.advisorMode ?? 'off',
})

const serializeDraft = (d: CompactionDraft) =>
  JSON.stringify([d.enabled, d.reserveTokens.trim(), d.keepRecentTokens.trim(), d.cacheWarming, d.deliveryMode, d.advisorMode])

function parseOptionalTokens(raw: string): { ok: true; value?: number } | { ok: false; error: string } {
  const trimmed = raw.trim()
  if (!trimmed) return { ok: true }
  const n = Number(trimmed)
  if (!Number.isInteger(n) || n < MIN_COMPACTION_TOKENS || n > MAX_COMPACTION_TOKENS) {
    return { ok: false, error: `须为 ${MIN_COMPACTION_TOKENS}–${MAX_COMPACTION_TOKENS} 之间的整数，或留空沿用引擎默认` }
  }
  return { ok: true, value: n }
}

export function SettingsCompactionPanel(props: {
  readonly settings: AppSettings
  readonly providers: readonly ProviderSummary[]
  readonly harnesses: readonly HarnessProbe[]
  readonly onMessage: (msg: string) => void
  readonly onRefresh: () => void
}) {
  const serverDraft = useMemo(() => draftFromSettings(props.settings), [
    props.settings.compaction?.enabled,
    props.settings.compaction?.reserveTokens,
    props.settings.compaction?.keepRecentTokens,
    props.settings.compaction?.cacheWarming,
    props.settings.review?.deliveryMode,
    props.settings.review?.advisorMode,
  ])
  const serverKey = useMemo(() => serializeDraft(serverDraft), [serverDraft])
  const [draft, setDraft] = useState<CompactionDraft>(serverDraft)
  const [baselineKey, setBaselineKey] = useState(serverKey)
  const [saving, setSaving] = useState(false)
  const isDirty = useMemo(() => serializeDraft(draft) !== baselineKey, [draft, baselineKey])

  useEffect(() => {
    if (serverKey !== baselineKey && !isDirty) {
      setDraft(serverDraft)
      setBaselineKey(serverKey)
    }
  }, [serverKey, baselineKey, isDirty, serverDraft])

  const update = <K extends keyof CompactionDraft>(key: K, val: CompactionDraft[K]) =>
    setDraft(prev => ({ ...prev, [key]: val }))

  const reviewerBinding = (props.settings.models as RoleModelsConfig | undefined)?.reviewer
  const diffHarnessId = props.settings.harnesses?.defaults?.diffReview
  const diffHarnessProbe = diffHarnessId ? props.harnesses.find(h => h.id === diffHarnessId) : undefined
  const reviewerProviderOk = reviewerBinding ? props.providers.some(p => p.id === reviewerBinding.provider) : false

  const reserveCheck = parseOptionalTokens(draft.reserveTokens)
  const keepCheck = parseOptionalTokens(draft.keepRecentTokens)
  const tokenError = !reserveCheck.ok ? `预留 Token ${reserveCheck.error}` : (!keepCheck.ok ? `保留最近 Token ${keepCheck.error}` : '')

  const handleDiscard = () => {
    setDraft(serverDraft); setBaselineKey(serverKey)
    props.onMessage('已放弃未保存的上下文与复核修改')
  }

  const handleSave = async () => {
    if (!reserveCheck.ok || !keepCheck.ok) { props.onMessage(tokenError); return }
    setSaving(true); props.onMessage('')
    try {
      const compaction: CompactionConfig = {
        enabled: draft.enabled,
        ...(reserveCheck.value !== undefined ? { reserveTokens: reserveCheck.value } : {}),
        ...(keepCheck.value !== undefined ? { keepRecentTokens: keepCheck.value } : {}),
        cacheWarming: draft.cacheWarming,
      }
      const review: ReviewSettings = { ...(props.settings.review ?? {}), deliveryMode: draft.deliveryMode, advisorMode: draft.advisorMode }
      await api.patchSettings({ compaction, review })
      setBaselineKey(serializeDraft(draft))
      props.onMessage('已保存上下文压缩与独立复核策略')
      props.onRefresh()
    } catch (e) { props.onMessage(e instanceof Error ? e.message : String(e)) }
    finally { setSaving(false) }
  }

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's' && !e.nativeEvent.isComposing) {
      e.preventDefault()
      if (!saving) void handleSave()
    }
  }

  return (
    <div className="gov-section" onKeyDown={onKeyDown}>
      <div className="gov-section-head">
        <div className="topbar-group">
          <h3 className="gov-section-title">上下文压缩与独立复核</h3>
          {isDirty && <span className="pill pill-brass" data-testid="compaction-dirty-pill">有未保存更改</span>}
        </div>
        <div className="topbar-group">
          {isDirty && (
            <button type="button" className="btn btn-ghost btn-xs" disabled={saving} onClick={handleDiscard}>
              <RotateCcw size={12} /> 放弃修改
            </button>
          )}
          <button type="button" className="btn btn-primary btn-xs" disabled={saving || Boolean(tokenError)} onClick={() => void handleSave()}>
            <Save size={12} /> 保存上下文与复核配置
          </button>
        </div>
      </div>

      {tokenError && <div className="harness-test-err" role="alert">{tokenError}</div>}

      <section className="gov-section">
        <h4 className="gov-section-title">上下文自动压缩（Pi 引擎）</h4>
        <div className="gov-section" data-setting-id="compaction-auto">
          <label className="check-label">
            <input type="checkbox" checked={draft.enabled} onChange={e => update('enabled', e.target.checked)} />
            启用上下文自动压缩
          </label>
          <div className="field-row">
            <label className="field">
              <span className="field-label">预留 Token（reserveTokens）</span>
              <input className="input mono" type="number" min={MIN_COMPACTION_TOKENS} max={MAX_COMPACTION_TOKENS}
                value={draft.reserveTokens} onChange={e => update('reserveTokens', e.target.value)}
                placeholder="默认如 16384，留空沿用引擎默认" />
            </label>
            <label className="field">
              <span className="field-label">保留最近 Token（keepRecentTokens）</span>
              <input className="input mono" type="number" min={MIN_COMPACTION_TOKENS} max={MAX_COMPACTION_TOKENS}
                value={draft.keepRecentTokens} onChange={e => update('keepRecentTokens', e.target.value)}
                placeholder="默认如 20000，留空沿用引擎默认" />
            </label>
          </div>
          <span className="gov-row-sub">说明：自动压缩默认复用当前会话主模型，以避免切换模型击穿 Prompt Cache。</span>
        </div>

        <div className="field" data-setting-id="compaction-cache">
          <span className="field-label">缓存保活（cacheWarming）</span>
          <SegmentedControl testId="compaction-cache-seg" ariaLabel="缓存保活策略"
            options={CACHE_OPTIONS} value={draft.cacheWarming} onChange={v => update('cacheWarming', v)} />
          <span className="gov-row-sub">流式保活仅在输出期间续温，空闲预热可在停顿间隙保持前缀缓存命中。</span>
        </div>
      </section>

      <section className="gov-section">
        <h4 className="gov-section-title">独立审查与顾问策略</h4>
        <div className="field-row">
          <div className="field" data-setting-id="review-delivery">
            <span className="field-label">独立 Diff 复核触发策略</span>
            <SegmentedControl testId="review-delivery-seg" ariaLabel="独立 Diff 复核触发策略"
              options={DELIVERY_OPTIONS} value={draft.deliveryMode} onChange={v => update('deliveryMode', v)} />
            <span className="gov-row-sub">自动分级按改动风险决定是否启动 LLM 独立复核。</span>
          </div>
          <div className="field" data-setting-id="review-advisor">
            <span className="field-label">独立顾问介入策略</span>
            <SegmentedControl testId="review-advisor-seg" ariaLabel="独立顾问介入策略"
              options={ADVISOR_OPTIONS} value={draft.advisorMode} onChange={v => update('advisorMode', v)} />
            <span className="gov-row-sub">按需呼叫允许工位主动请教，交付前强审在高风险合并前拦截。</span>
          </div>
        </div>

        <div className="gov-card" data-testid="review-binding-summary">
          <div className="gov-card-meta">
            <span>当前绑定：</span>
            <span className={`pill mono${reviewerBinding && !reviewerProviderOk ? ' pill-brass' : ''}`}>
              reviewer：{reviewerBinding ? `${reviewerBinding.provider} / ${reviewerBinding.model}` : '未指定（自动回退）'}
            </span>
            <span className={`pill mono${diffHarnessProbe?.readiness === 'needs_auth' ? ' pill-brass' : ''}`}>
              diffReview：{diffHarnessId ? harnessDisplayName(diffHarnessId) : '未指定（内置 Pi）'}
            </span>
          </div>
          <span className="gov-row-sub">即使关闭 LLM 复核（off），阶段 0/1 的零 Token 确定性护栏仍会诚实执行并输出三态结论。</span>
        </div>
      </section>
    </div>
  )
}
