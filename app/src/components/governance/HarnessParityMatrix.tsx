/** 执行器能力对等矩阵：按实测状态展示 Codex / agy / Pi / OpenCode / Claude 对等能力，未实测标「未测」。 */
import type { HarnessProbe, WorkerHarnessId } from '../../types'

const MATRIX_TARGETS: ReadonlyArray<{
  readonly id: WorkerHarnessId
  readonly label: string
  readonly protocol: string
  readonly mcpBridge: string
  readonly readOnlyLock: string
}> = [
  { id: 'pi', label: 'Pi 内置', protocol: '进程内直连', mcpBridge: '进程内工具', readOnlyLock: '支持' },
  { id: 'codex', label: 'Codex', protocol: 'app-server JSON-RPC', mcpBridge: '本机 HTTP MCP', readOnlyLock: '编码/审查' },
  { id: 'agy', label: 'Antigravity', protocol: 'ACP', mcpBridge: '本机 HTTP MCP', readOnlyLock: '协议层拒写' },
  { id: 'opencode', label: 'OpenCode', protocol: 'ACP / Serve', mcpBridge: '本机 HTTP MCP', readOnlyLock: '未测' },
  { id: 'claude', label: 'Claude Code', protocol: 'stream-json', mcpBridge: '本机 HTTP MCP', readOnlyLock: '预留只读' },
]

export function HarnessParityMatrix(props: { readonly probes: readonly HarnessProbe[] }) {
  const probeMap = new Map(props.probes.map(p => [p.id, p]))
  return (
    <section className="gov-section" data-testid="harness-parity-matrix">
      <div className="gov-section-head">
        <h3 className="gov-section-title">能力对等矩阵</h3>
        <span className="gov-row-sub">遵循 P1 原生零阉割原则，未实测项诚实标示为「未测」</span>
      </div>
      <div className="gov-table-wrap">
        <table className="gov-table">
          <thead>
            <tr><th>执行器</th><th>就绪状态</th><th>协议栈</th><th>工具扩展</th><th>只读/角色约束</th></tr>
          </thead>
          <tbody>
            {MATRIX_TARGETS.map(row => {
              const p = probeMap.get(row.id)
              const st = !p ? '未测' : p.readiness === 'ready' ? '就绪' : p.readiness === 'needs_auth' ? '需登录' : p.readiness === 'disabled' ? '已停用' : '未安装'
              return (
                <tr key={row.id}>
                  <td>{row.label}</td>
                  <td><span className={`pill ${st === '就绪' ? 'pill-sage' : st === '需登录' ? 'pill-brass' : ''}`}>{st}</span></td>
                  <td className="mono">{row.protocol}</td>
                  <td>{row.mcpBridge}</td>
                  <td>{row.readOnlyLock}</td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    </section>
  )
}
