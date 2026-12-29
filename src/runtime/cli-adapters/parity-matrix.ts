/** 执行器能力对等矩阵（P1 原生零阉割 & P3 三态诚实）：如实区分实测、回放夹具验证与未测状态。 */
import type { HarnessProbeInfo, WorkerHarnessId } from './types.ts'

export type ParityMeasuredStatus = 'verified' | 'fixture_verified' | 'unmeasured'

export interface HarnessParityRow {
  readonly id: WorkerHarnessId | 'muse'
  readonly label: string
  readonly protocol: string
  readonly mcpBridge: string
  readonly readOnlyConstraint: string
  readonly measuredStatus: ParityMeasuredStatus
  readonly notes: string
}

export function buildHarnessParityMatrix(
  probes: readonly HarnessProbeInfo[],
  museStatus?: { readonly peerCount: number; readonly hasActivity: boolean },
): readonly HarnessParityRow[] {
  const byId = new Map(probes.map(p => [p.id, p]))
  const statusOf = (id: WorkerHarnessId, hasFixture: boolean): ParityMeasuredStatus => {
    const p = byId.get(id)
    if (p?.available && p.readiness === 'ready') return 'verified'
    return hasFixture ? 'fixture_verified' : 'unmeasured'
  }
  return [
    {
      id: 'pi', label: 'Pi (Embedded)', protocol: 'in-process', mcpBridge: '进程内直调 (零绕桥)',
      readOnlyConstraint: '深谋 5 只读工具 + 工作区沙箱',
      measuredStatus: byId.get('pi')?.readiness === 'ready' ? 'verified' : 'unmeasured',
      notes: '默认保留工作区扩展/技能/AGENTS.md 叠加，仅 strictIsolation 关停',
    },
    {
      id: 'codex', label: 'Codex', protocol: 'app-server --stdio', mcpBridge: '本机 /mcp (gw_*) + 保留原生 MCP',
      readOnlyConstraint: '编码/独立审查（on-request + requestUserInput 桥）',
      measuredStatus: statusOf('codex', true),
      notes: '常驻 app-server 协议驱动（含 thread/compact 与 M3 ≤800 字内存注入）',
    },
    {
      id: 'agy', label: 'Antigravity CLI', protocol: 'ACP stdio JSON-RPC', mcpBridge: '深谋仅宿主 /mcp；工位增量叠加',
      readOnlyConstraint: '协议层 readOnly 硬拒写 + 屏蔽全局写 MCP + --no-sandbox',
      measuredStatus: statusOf('agy', true),
      notes: byId.get('agy')?.available ? '本机已安装 agy' : '本机暂缺 agy 二进制，已通过 ACP JSON-RPC 回放夹具验证并自动落 Pi 旗舰备胎',
    },
    {
      id: 'claude', label: 'Claude Code', protocol: '双向 stream-json (control_request)', mcpBridge: '非严格 --mcp-config /mcp',
      readOnlyConstraint: '--permission-mode plan + control_request(can_use_tool) 协议拦截 + --strict-mcp-config',
      measuredStatus: statusOf('claude', true),
      notes: 'BYOK 不自动加 --bare，保留原生 MCP 与插件；编码默认 default+stdio 双向审批，abort 优先协议 interrupt 保活常驻进程',
    },
    {
      id: 'gemini', label: 'Gemini CLI', protocol: 'ACP stdio JSON-RPC', mcpBridge: '本机 /mcp (gw_*)',
      readOnlyConstraint: 'ACP session/request_permission 门控',
      measuredStatus: statusOf('gemini', true),
      notes: byId.get('gemini')?.available ? '本机已安装 gemini' : '缺本机二进制时已通过 stdio JSON-RPC 回放夹具验证',
    },
    {
      id: 'opencode', label: 'OpenCode', protocol: 'ACP (P2 评估 serve)', mcpBridge: '本机 /mcp (gw_*)',
      readOnlyConstraint: 'ACP session/request_permission 门控',
      measuredStatus: statusOf('opencode', true),
      notes: byId.get('opencode')?.available ? '本机已安装 opencode' : '缺本机二进制时走 ACP 回放夹具；openCode serve 待 Phase 4/P2 实测',
    },
    {
      id: 'muse', label: 'Muse (外部代理)', protocol: 'MCP 边缘信箱 (/mcp/muse)', mcpBridge: '3 工具窄白名单 (report / pull / ack)',
      readOnlyConstraint: 'external_untrusted 强制入 M6 待裁 · L4 未测',
      measuredStatus: !museStatus || museStatus.peerCount === 0 ? 'unmeasured' : museStatus.hasActivity ? 'verified' : 'fixture_verified',
      notes: museStatus && museStatus.peerCount > 0
        ? `已接入 ${museStatus.peerCount} 个 Muse 出口（L1/L2/L3 就绪，L4 仅可见不可控 unmeasured）`
        : '尚未配对 Muse 出口（可在远程接入配置 VPS 边缘信箱，L4 标 unmeasured）',
    },
  ]
}
