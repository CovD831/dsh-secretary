/** 「技能与 MCP」分区：三层技能归属 + 外部 CLI 专用本机 MCP 桥 + MCP AssetPolicy 三档预设。 */
import { useState } from 'react'
import { readAssetPolicyDefaults, writeAssetPolicyDefault } from '../../lib/api-assets'
import type { AssetPolicyTier } from '../../types'
import { AssetPolicyControl } from './AssetPolicyControl'
import { McpServersPanel } from './McpServersPanel'
import { SegmentedControl, type SegmentedOption } from './SegmentedControl'
import { SkillsPanel } from './SkillsPanel'

const SUB_OPTIONS: readonly SegmentedOption<'skills' | 'mcp'>[] = [
  { value: 'skills', label: '三层技能库' },
  { value: 'mcp', label: '本机 MCP 桥与外部服务' },
]

export function SkillsAndMcpPanel(props: {
  readonly initialSub?: 'skills' | 'mcp'
  readonly onMessage: (msg: string) => void
}) {
  const [sub, setSub] = useState<'skills' | 'mcp'>(props.initialSub ?? 'skills')
  const [mcpPolicy, setMcpPolicy] = useState<AssetPolicyTier>(() => readAssetPolicyDefaults().mcp)

  const handlePolicy = (tier: AssetPolicyTier) => {
    setMcpPolicy(tier)
    writeAssetPolicyDefault('mcp', tier)
    props.onMessage(`已更新 MCP 资产默认策略档位：${tier}`)
  }

  return (
    <div className="gov-section" data-setting-id="skills-panel">
      <div className="conn-toolbar">
        <SegmentedControl
          size="xs" testId="skills-mcp-seg" ariaLabel="技能与 MCP 切换"
          options={SUB_OPTIONS} value={sub} onChange={setSub}
        />
        <AssetPolicyControl scope="mcp" value={mcpPolicy} onChange={handlePolicy} />
      </div>

      <div className="gov-card">
        <div className="gov-row-sub">
          技能三层归属：仓库原生留原地只读 · 中央自有存 stateDir/skills · 本机导入仅登记路径引用不拷贝。本机 MCP 桥专供外部 CLI 子进程按角色裁剪挂载。
        </div>
      </div>

      {sub === 'skills' ? <SkillsPanel onMessage={props.onMessage} /> : <McpServersPanel onMessage={props.onMessage} />}
    </div>
  )
}
