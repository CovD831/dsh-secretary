/** 请求前预算硬停闸配置分区：直接编辑美元/次数阈值并失焦自动持久保存。 */
import { useEffect, useState } from 'react'
import { fetchBudgetSnapshot, updateBudgetConfig, type BudgetConfigView } from '../../lib/api-media-muse'

type EditableBudgetKey = 'threadHardUsd' | 'dailyTextUsd' | 'dailyMediaUsd' | 'mediaTaskMaxCalls' | 'mediaDailyMaxCalls' | 'webApiDailyMaxCalls'

const BUDGET_FIELDS: ReadonlyArray<{ readonly key: EditableBudgetKey; readonly label: string; readonly step: string }> = [
  { key: 'threadHardUsd', label: '单工位美元硬顶', step: '0.5' },
  { key: 'dailyTextUsd', label: '文本模型每日上限', step: '1' },
  { key: 'dailyMediaUsd', label: '媒体生成每日上限', step: '1' },
  { key: 'mediaTaskMaxCalls', label: '单任务媒体次数上限', step: '1' },
  { key: 'mediaDailyMaxCalls', label: '媒体每日总次数上限', step: '5' },
  { key: 'webApiDailyMaxCalls', label: '联网接口每日次数上限', step: '10' },
]

export function BudgetWatermarksSection(props: { readonly onMessage: (msg: string) => void }) {
  const [config, setConfig] = useState<BudgetConfigView | null>(null)
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [busyKey, setBusyKey] = useState('')

  useEffect(() => {
    let live = true
    void fetchBudgetSnapshot()
      .then(snap => {
        if (!live || !snap?.config) return
        setConfig(snap.config)
        const d: Record<string, string> = {}
        for (const f of BUDGET_FIELDS) d[f.key] = String(snap.config[f.key])
        setDrafts(d)
      })
      .catch(() => undefined)
    return () => { live = false }
  }, [])

  const commitField = async (key: EditableBudgetKey, label: string) => {
    if (!config) return
    const raw = (drafts[key] ?? '').trim()
    const num = Number(raw)
    if (!Number.isFinite(num) || num <= 0) {
      setDrafts(prev => ({ ...prev, [key]: String(config[key]) }))
      props.onMessage(`${label}须为大于 0 的数字`)
      return
    }
    if (num === config[key]) return
    setBusyKey(key)
    try {
      const next = await updateBudgetConfig({ [key]: num })
      setConfig(next.config)
      setDrafts(prev => ({ ...prev, [key]: String(next.config[key]) }))
      props.onMessage(`已更新${label}为 ${next.config[key]}`)
    } catch (e) {
      setDrafts(prev => ({ ...prev, [key]: String(config[key]) }))
      props.onMessage(e instanceof Error ? e.message : String(e))
    } finally { setBusyKey('') }
  }

  return (
    <section className="gov-section" data-setting-id="budget-watermarks">
      <div className="gov-section-head">
        <h3 className="gov-section-title">请求前预算硬停闸与次数保护</h3>
        <span className="gov-row-sub">80% 软预警不停机 · 100% 下次请求前拒放 · 失焦即生效</span>
      </div>
      <div className="gov-pref-list">
        {BUDGET_FIELDS.map(f => (
          <div key={f.key} className="gov-pref-row">
            <div className="gov-pref-copy">
              <span className="gov-pref-title">{f.label}</span>
              <span className="gov-pref-desc">{f.key.includes('Usd') ? '美元阈值（无单价模型自动退化为次数上限保护）' : '按次硬熔断保护'}</span>
            </div>
            <div className="gov-pref-ctrl">
              <input
                className="input input-sm mono gov-num-input"
                type="number"
                step={f.step}
                min={0.1}
                disabled={!config || busyKey === f.key}
                value={drafts[f.key] ?? ''}
                onChange={e => setDrafts(prev => ({ ...prev, [f.key]: e.target.value }))}
                onBlur={() => void commitField(f.key, f.label)}
                onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); void commitField(f.key, f.label) } }}
              />
            </div>
          </div>
        ))}
      </div>
    </section>
  )
}
