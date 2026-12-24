/** 个性化与全局规则子面板：用户画像、全局 Agent 规则与代码审查准则（UTF-8 字节计数与显式保存/放弃）。 */
import { RotateCcw, Save } from 'lucide-react'
import { useEffect, useMemo, useState, type KeyboardEvent } from 'react'
import { api } from '../../lib/api'
import type { AppSettings } from '../../types'

const MAX_NICKNAME = 80
const MAX_OCCUPATION = 120
const MAX_ABOUT = 4000
const MAX_GLOBAL_BYTES = 16_384
const MAX_REVIEW_BYTES = 8_192
const textEncoder = new TextEncoder()

function utf8Bytes(val: string): number {
  return textEncoder.encode(val).length
}

interface DraftState {
  nickname: string
  occupation: string
  about: string
  globalInstructions: string
  applyToWorkers: boolean
  customRules: string
}

function draftFromSettings(settings: AppSettings): DraftState {
  const p = settings.personalization
  return {
    nickname: p?.nickname ?? '',
    occupation: p?.occupation ?? '',
    about: p?.about ?? '',
    globalInstructions: p?.globalInstructions ?? '',
    applyToWorkers: p?.applyToWorkers !== false,
    customRules: settings.review?.customRules ?? '',
  }
}

function serializeDraft(d: DraftState): string {
  return JSON.stringify([d.nickname, d.occupation, d.about, d.globalInstructions, d.applyToWorkers, d.customRules])
}

export function SettingsPersonalizationPanel(props: {
  readonly settings: AppSettings
  readonly onMessage: (msg: string) => void
  readonly onRefresh: () => void
}) {
  const serverDraft = useMemo(() => draftFromSettings(props.settings), [
    props.settings.personalization?.nickname,
    props.settings.personalization?.occupation,
    props.settings.personalization?.about,
    props.settings.personalization?.globalInstructions,
    props.settings.personalization?.applyToWorkers,
    props.settings.review?.customRules,
  ])
  const serverKey = useMemo(() => serializeDraft(serverDraft), [serverDraft])

  const [draft, setDraft] = useState<DraftState>(serverDraft)
  const [baselineKey, setBaselineKey] = useState<string>(serverKey)
  const [saving, setSaving] = useState(false)

  const isDirty = useMemo(() => serializeDraft(draft) !== baselineKey, [draft, baselineKey])

  useEffect(() => {
    if (serverKey !== baselineKey && !isDirty) {
      setDraft(serverDraft)
      setBaselineKey(serverKey)
    }
  }, [serverKey, baselineKey, isDirty, serverDraft])

  const globalBytes = useMemo(() => utf8Bytes(draft.globalInstructions), [draft.globalInstructions])
  const reviewBytes = useMemo(() => utf8Bytes(draft.customRules), [draft.customRules])
  const globalOverflow = globalBytes > MAX_GLOBAL_BYTES
  const reviewOverflow = reviewBytes > MAX_REVIEW_BYTES
  const aboutOverflow = draft.about.length > MAX_ABOUT
  const hasOverflow = globalOverflow || reviewOverflow || aboutOverflow

  const update = <K extends keyof DraftState>(key: K, val: DraftState[K]) => {
    setDraft(prev => ({ ...prev, [key]: val }))
  }

  const handleDiscard = () => {
    setDraft(serverDraft)
    setBaselineKey(serverKey)
    props.onMessage('已放弃未保存的个性化与规则修改')
  }

  const handleSave = async () => {
    if (hasOverflow) {
      props.onMessage('存在超出字节或字符上限的内容，请精简后再保存')
      return
    }
    setSaving(true)
    props.onMessage('')
    try {
      const nextPersonalization = {
        nickname: draft.nickname.trim(),
        occupation: draft.occupation.trim(),
        about: draft.about,
        globalInstructions: draft.globalInstructions,
        applyToWorkers: draft.applyToWorkers,
      }
      const nextReview = {
        ...(props.settings.review ?? {}),
        customRules: draft.customRules,
      }
      await api.patchSettings({ personalization: nextPersonalization, review: nextReview })
      const savedKey = serializeDraft({
        ...draft,
        nickname: nextPersonalization.nickname,
        occupation: nextPersonalization.occupation,
      })
      setDraft(prev => ({
        ...prev,
        nickname: nextPersonalization.nickname,
        occupation: nextPersonalization.occupation,
      }))
      setBaselineKey(savedKey)
      props.onMessage('已保存个性化偏好与全局规则')
      props.onRefresh()
    } catch (e) {
      props.onMessage(e instanceof Error ? e.message : String(e))
    } finally {
      setSaving(false)
    }
  }

  const onPanelKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
      e.preventDefault()
      if (!saving && !hasOverflow) void handleSave()
    }
  }

  return (
    <div className="gov-section" onKeyDown={onPanelKeyDown}>
      <div className="gov-section-head">
        <div className="topbar-group">
          <h3 className="gov-section-title">个性化与全局规则</h3>
          {isDirty && <span className="pill pill-brass" data-testid="personalization-dirty-pill">有未保存更改</span>}
        </div>
        <div className="topbar-group">
          <button type="button" className="btn btn-ghost btn-xs" disabled={saving || !isDirty} onClick={handleDiscard}>
            <RotateCcw size={12} /> 放弃修改
          </button>
          <button type="button" className="btn btn-primary btn-xs" disabled={saving || hasOverflow} onClick={() => void handleSave()}>
            <Save size={12} /> 保存个性化与规则
          </button>
        </div>
      </div>

      {hasOverflow && (
        <div className="harness-test-err" role="alert" data-testid="personalization-overflow-error">
          内容超出上限：
          {aboutOverflow ? ` 用户背景 ${draft.about.length}/${MAX_ABOUT} 字符` : ''}
          {globalOverflow ? ` 全局规则 ${globalBytes.toLocaleString()}/${MAX_GLOBAL_BYTES.toLocaleString()} B` : ''}
          {reviewOverflow ? ` 审查准则 ${reviewBytes.toLocaleString()}/${MAX_REVIEW_BYTES.toLocaleString()} B` : ''}
          ，已阻止保存。
        </div>
      )}

      <section className="gov-section" data-setting-id="personalization-about">
        <h4 className="gov-section-title">关于你（用户画像）</h4>
        <div className="field-row">
          <label className="field">
            <span className="field-label">称呼（Nickname）</span>
            <input
              className="input"
              maxLength={MAX_NICKNAME}
              value={draft.nickname}
              onChange={e => update('nickname', e.target.value)}
              placeholder="希望总秘如何称呼你"
            />
          </label>
          <label className="field">
            <span className="field-label">角色 / 职业（Occupation）</span>
            <input
              className="input"
              maxLength={MAX_OCCUPATION}
              value={draft.occupation}
              onChange={e => update('occupation', e.target.value)}
              placeholder="如：全栈工程师、产品负责人"
            />
          </label>
        </div>
        <label className="field">
          <div className="conn-field-head">
            <span className="field-label">补充背景与沟通偏好</span>
            <span className={`pill mono tabular${aboutOverflow ? ' pill-rust' : ''}`}>
              {draft.about.length.toLocaleString()} / {MAX_ABOUT.toLocaleString()} 字符
            </span>
          </div>
          <textarea
            className="gov-textarea"
            rows={4}
            maxLength={MAX_ABOUT}
            value={draft.about}
            onChange={e => update('about', e.target.value)}
            placeholder="例如：偏好先说结论、重视类型安全与最小改动、避免冗长铺垫……"
          />
        </label>
      </section>

      <section className="gov-section" data-setting-id="personalization-rules">
        <div className="gov-section-head">
          <h4 className="gov-section-title">全局 Agent 规则</h4>
          <span className={`pill mono tabular${globalOverflow ? ' pill-rust' : ''}`} data-testid="global-rules-bytes">
            {globalBytes.toLocaleString()} / {MAX_GLOBAL_BYTES.toLocaleString()} B (16 KB)
          </span>
        </div>
        <label className="check-label">
          <input
            type="checkbox"
            checked={draft.applyToWorkers}
            onChange={e => update('applyToWorkers', e.target.checked)}
          />
          同时应用到编码工位与子任务（推荐）
        </label>
        <textarea
          className="gov-textarea mono"
          rows={6}
          data-testid="global-rules-input"
          value={draft.globalInstructions}
          onChange={e => update('globalInstructions', e.target.value)}
          placeholder="填写对所有会话生效的协作约束、代码风格或交付标准（会以 KV-Cache 友好的增量方式同步）。"
        />
      </section>

      <section className="gov-section" data-setting-id="personalization-review-rules">
        <div className="gov-section-head">
          <h4 className="gov-section-title">代码审查准则</h4>
          <span className={`pill mono tabular${reviewOverflow ? ' pill-rust' : ''}`} data-testid="review-rules-bytes">
            {reviewBytes.toLocaleString()} / {MAX_REVIEW_BYTES.toLocaleString()} B (8 KB)
          </span>
        </div>
        <textarea
          className="gov-textarea mono"
          rows={5}
          data-testid="review-rules-input"
          value={draft.customRules}
          onChange={e => update('customRules', e.target.value)}
          placeholder="补充独立审查员在 Diff 复核时必须重点检查的项目红线与反模式。"
        />
        <span className="gov-row-sub">快捷键：面板内按 Cmd/Ctrl + S 可直接保存。</span>
      </section>
    </div>
  )
}
