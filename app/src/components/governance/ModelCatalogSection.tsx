/** Flova 风格模型目录：API Key / 订阅双页签 + 6 模态过滤 + 本地/云端外传与计费标注。 */
import { useEffect, useMemo, useState } from 'react'
import { fetchAssetsSummary, inferModelModalities, type AssetSummaryItem } from '../../lib/api-assets'
import type { HarnessProbe, ModelModality, ProviderSummary } from '../../types'
import { AssetHealthBadge } from './AssetPolicyControl'
import { SegmentedControl, type SegmentedOption } from './SegmentedControl'

const AUTH_TABS: readonly SegmentedOption<'api_key' | 'subscription'>[] = [
  { value: 'api_key', label: 'API Key（含中转/本机）' },
  { value: 'subscription', label: '订阅（官方 CLI）' },
]

const MODALITY_FILTERS: ReadonlyArray<{ readonly id: 'all' | ModelModality; readonly label: string }> = [
  { id: 'all', label: '全部模态' },
  { id: 'text', label: '文本' },
  { id: 'code', label: '代码' },
  { id: 'image', label: '图像' },
  { id: 'video', label: '视频' },
  { id: 'audio', label: '音频' },
  { id: 'embedding', label: '向量' },
]

export function ModelCatalogSection(props: {
  readonly providers: readonly ProviderSummary[]
  readonly harnesses: readonly HarnessProbe[]
}) {
  const [authTab, setAuthTab] = useState<'api_key' | 'subscription'>('api_key')
  const [modality, setModality] = useState<'all' | ModelModality>('all')
  const [assets, setAssets] = useState<readonly AssetSummaryItem[]>([])

  useEffect(() => {
    let live = true
    void fetchAssetsSummary({ providers: props.providers, harnesses: props.harnesses })
      .then(res => { if (live) setAssets(res.items.filter(i => i.kind === 'model')) })
    return () => { live = false }
  }, [props.providers, props.harnesses])

  const filtered = useMemo(() => assets.filter(item => {
    if ((item.authMode ?? 'api_key') !== authTab) return false
    if (modality === 'all') return true
    if (item.modalities?.includes(modality)) return true
    const prov = props.providers.find(p => `model:${p.id}` === item.id)
    return Boolean(prov?.models.some(m => inferModelModalities(m.id).includes(modality)))
  }), [assets, authTab, modality, props.providers])

  return (
    <section className="gov-section" data-setting-id="model-modalities">
      <div className="gov-section-head">
        <h3 className="gov-section-title">模型接入目录</h3>
        <SegmentedControl
          size="xs" testId="model-auth-tabs" ariaLabel="模型接入方式"
          options={AUTH_TABS} value={authTab} onChange={setAuthTab}
        />
      </div>

      <div className="gov-modality-bar" role="group" aria-label="按模态过滤">
        {MODALITY_FILTERS.map(f => (
          <button
            key={f.id} type="button"
            className={`sidebar-filter-pill${modality === f.id ? ' is-active' : ''}`}
            aria-pressed={modality === f.id}
            onClick={() => setModality(f.id)}
          >
            {f.label}
          </button>
        ))}
      </div>

      {filtered.length === 0 ? (
        <div className="muted">
          {authTab === 'subscription' ? '尚未检测到可用的官方订阅 CLI（如 Codex / Claude / agy）。' : '当前筛选模态下暂无已接入的模型接口。'}
        </div>
      ) : (
        <div className="gov-list">
          {filtered.map(item => {
            const isLocal = item.capabilitiesHint?.includes('本机')
            return (
              <div key={item.id} className="gov-row">
                <div className="gov-row-main">
                  <span className="gov-row-title">
                    {item.name}
                    <AssetHealthBadge status={item.status} />
                  </span>
                  <span className="gov-row-sub mono">
                    {item.capabilitiesHint ?? (authTab === 'subscription' ? '官方 CLI 订阅' : 'API Key')}
                    {' · '}
                    {authTab === 'subscription' ? '订阅额度 · 仅官方 CLI' : isLocal ? '本机网关 · 零外传' : '云端外传 · 按量计费'}
                  </span>
                </div>
                <span className="pill">{(item.modalities ?? ['text']).join(' / ')}</span>
              </div>
            )
          })}
        </div>
      )}
    </section>
  )
}
