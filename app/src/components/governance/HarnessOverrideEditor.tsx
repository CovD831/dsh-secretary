import { Save } from 'lucide-react'
import { useMemo } from 'react'
import type { HarnessProbe, ProviderSummary, RoutingPoolSummary } from '../../types'
import { ModelPickerPopover } from '../model-picker/ModelPickerPopover'
import { SegmentedControl, type SegmentedOption } from './SegmentedControl'

const EFFORTS: readonly SegmentedOption<string>[] = [
  { value: '', label: '默认' }, { value: 'low', label: 'low' }, { value: 'medium', label: 'medium' },
  { value: 'high', label: 'high' }, { value: 'xhigh', label: 'xhigh' },
]

export function HarnessOverrideEditor(props: {
  readonly harness: HarnessProbe
  readonly providers: readonly ProviderSummary[]
  readonly pools: readonly RoutingPoolSummary[]
  readonly hasOverride: boolean
  readonly saving: boolean
  readonly draftProvider: string
  readonly draftModel: string
  readonly draftEffort: string
  readonly draftEnabled: boolean
  readonly draftStrict: boolean
  readonly draftCommand: string
  readonly draftExtraArgs: string
  readonly onProvider: (v: string) => void
  readonly onModel: (v: string) => void
  readonly onEffort: (v: string) => void
  readonly onEnabled: (v: boolean) => void
  readonly onStrict: (v: boolean) => void
  readonly onCommand: (v: string) => void
  readonly onExtraArgs: (v: string) => void
  readonly onSave: (resetNative: boolean) => void
}) {
  const h = props.harness
  const scopedProviders = useMemo(() => (
    props.draftProvider ? props.providers.filter(p => p.id === props.draftProvider) : []
  ), [props.draftProvider, props.providers])
  const scopedPools = useMemo(() => (
    props.draftProvider ? props.pools.filter(pl => pl.id === props.draftProvider) : []
  ), [props.draftProvider, props.pools])
  const nativeModels = props.draftProvider ? [] : (h.detectedConfig?.availableModels ?? [])

  return (
    <div className="harness-card-editor">
      <div className="field-row">
        <label className="field">
          <span className="field-label">认证与模型来源</span>
          <select className="select" value={props.draftProvider} onChange={e => props.onProvider(e.target.value)}>
            <option value="">使用原生登录与配置（默认，保留官方订阅/折扣）</option>
            {props.pools.map(pl => <option key={pl.id} value={pl.id}>路由池：{pl.name} ({pl.api} · {pl.models.length})</option>)}
            {props.providers.map(p => <option key={p.id} value={p.id}>自定义接口：{p.name ?? p.id} ({p.models.length})</option>)}
          </select>
        </label>
        <div className="field">
          <span className="field-label">指定模型 ID（可留空）</span>
          <ModelPickerPopover
            testId={`harness-model-${h.id}`}
            ariaLabel={`${h.id} 指定模型`}
            valueMode="bare-model"
            allowCustomInput
            emptyLabel="跟随客户端默认模型"
            value={props.draftModel}
            providers={scopedProviders}
            pools={scopedPools}
            nativeModels={nativeModels}
            onChange={props.onModel}
          />
        </div>
      </div>

      <details className="gov-details" data-testid={`harness-advanced-${h.id}`}>
        <summary>高级进程覆盖（命令路径 · 额外参数 · 严格沙箱 · 停用）</summary>
        <div className="gov-details-body">
          <div className="topbar-group">
            <label className="check-label">
              <input type="checkbox" checked={props.draftEnabled} onChange={e => props.onEnabled(e.target.checked)} />
              启用此执行器
            </label>
            <label className="check-label">
              <input type="checkbox" checked={props.draftStrict} onChange={e => props.onStrict(e.target.checked)} />
              严格沙箱隔离（strictIsolation）
            </label>
          </div>
          <label className="field">
            <span className="field-label">自定义命令路径（command）</span>
            <input className="input mono" value={props.draftCommand} onChange={e => props.onCommand(e.target.value)} placeholder="留空自动从 PATH 探测" />
          </label>
          <label className="field">
            <span className="field-label">额外启动参数（extraArgs，空格或每行一个参数）</span>
            <textarea className="gov-textarea mono" rows={2} value={props.draftExtraArgs} onChange={e => props.onExtraArgs(e.target.value)} placeholder="如：--sandbox&#10;--max-turns 20" />
          </label>
        </div>
      </details>

      <div className="harness-card-head">
        <div className="gov-role-controls">
          <span className="field-label">推理强度</span>
          <SegmentedControl
            size="xs"
            testId={`harness-effort-${h.id}`}
            ariaLabel={`${h.id} 推理强度`}
            options={EFFORTS}
            value={props.draftEffort}
            onChange={props.onEffort}
          />
        </div>
        <div className="topbar-group">
          {props.hasOverride && (
            <button type="button" className="btn btn-ghost btn-xs" disabled={props.saving} onClick={() => props.onSave(true)}>
              恢复原生默认
            </button>
          )}
          <button type="button" className="btn btn-primary btn-xs" disabled={props.saving} onClick={() => props.onSave(false)}>
            <Save size={11} /> 保存配置
          </button>
        </div>
      </div>
    </div>
  )
}
