/** 三类高风险资产（connector / model / mcp）3 档策略预设与真实健康态标签组件。 */
import type { AssetHealthStatus, AssetPolicyScopeKind, AssetPolicyTier } from '../../types'
import { SegmentedControl, type SegmentedOption } from './SegmentedControl'

const POLICY_OPTIONS: readonly SegmentedOption<AssetPolicyTier>[] = [
  { value: 'readonly', label: '只读', title: '仅允许读取，所有写操作拒绝或人工确认' },
  { value: 'standard', label: '标准', title: '读放行、可逆写首次问记住、不可逆锁死逐次' },
  { value: 'strict', label: '严格', title: '读写与调用均逐次审批，无头模式零豁免' },
]

const STATUS_META: Record<AssetHealthStatus, { readonly cls: string; readonly label: string }> = {
  ready: { cls: 'pill-sage', label: '就绪' },
  needs_auth: { cls: 'pill-rust', label: '需鉴权' },
  degraded: { cls: 'pill-brass', label: '降级' },
  unmeasured: { cls: 'pill-slate', label: '未测' },
}

export function AssetHealthBadge({ status }: { readonly status: AssetHealthStatus }) {
  const m = STATUS_META[status] ?? STATUS_META.unmeasured
  return <span className={`pill ${m.cls}`}>{m.label}</span>
}

export function AssetPolicyControl(props: {
  readonly scope: AssetPolicyScopeKind
  readonly value: AssetPolicyTier
  readonly disabled?: boolean
  readonly onChange: (tier: AssetPolicyTier) => void
}) {
  return (
    <SegmentedControl
      size="xs"
      testId={`asset-policy-${props.scope}`}
      ariaLabel={`${props.scope} 默认策略档位`}
      options={POLICY_OPTIONS}
      value={props.value}
      disabled={props.disabled}
      onChange={props.onChange}
    />
  )
}
