/** 执行器能力对等矩阵：优先拉取服务端实测矩阵（含 Muse 外部代理），离线或未就绪时回退本地探测。 */
import { useEffect, useState } from 'react'
import { fetchHarnessParity, type HarnessParityItemView } from '../../lib/api-media-muse'
import type { HarnessProbe, WorkerHarnessId } from '../../types'

const FALLBACK_ROWS: ReadonlyArray<HarnessParityItemView> = [
  { id: 'pi', label: 'Pi 内置', protocol: '进程内直连', mcpBridge: '进程内工具', readOnlyConstraint: '支持', measuredStatus: 'unmeasured', notes: '' },
  { id: 'codex', label: 'Codex', protocol: 'app-server JSON-RPC', mcpBridge: '本机 HTTP MCP', readOnlyConstraint: '编码/审查', measuredStatus: 'fixture_verified', notes: '' },
  { id: 'agy', label: 'Antigravity', protocol: 'ACP', mcpBridge: '本机 HTTP MCP', readOnlyConstraint: '协议层拒写', measuredStatus: 'fixture_verified', notes: '' },
  { id: 'claude', label: 'Claude Code', protocol: 'stream-json', mcpBridge: '本机 HTTP MCP', readOnlyConstraint: '预留只读', measuredStatus: 'fixture_verified', notes: '' },
  { id: 'gemini', label: 'Gemini CLI', protocol: 'ACP stdio', mcpBridge: '本机 HTTP MCP', readOnlyConstraint: '权限门控', measuredStatus: 'fixture_verified', notes: '' },
  { id: 'opencode', label: 'OpenCode', protocol: 'ACP / Serve', mcpBridge: '本机 HTTP MCP', readOnlyConstraint: '权限门控', measuredStatus: 'fixture_verified', notes: '' },
  { id: 'muse', label: 'Muse 外部代理', protocol: 'MCP 边缘信箱', mcpBridge: '3 工具白名单', readOnlyConstraint: '仅提案 · L4 未测', measuredStatus: 'unmeasured', notes: '' },
]

const STATUS_LABEL: Readonly<Record<HarnessParityItemView['measuredStatus'], string>> = {
  verified: '已实测',
  fixture_verified: '夹具验证',
  unmeasured: '未测',
}

export function HarnessParityMatrix(props: { readonly probes: readonly HarnessProbe[] }) {
  const [liveRows, setLiveRows] = useState<readonly HarnessParityItemView[] | null>(null)

  useEffect(() => {
    let live = true
    void fetchHarnessParity()
      .then(res => { if (live && Array.isArray(res.items) && res.items.length > 0) setLiveRows(res.items) })
      .catch(() => undefined)
    return () => { live = false }
  }, [props.probes.length])

  const probeMap = new Map(props.probes.map(p => [p.id, p]))
  const rows: readonly HarnessParityItemView[] = liveRows ?? FALLBACK_ROWS.map(r => {
    if (r.id === 'muse') return r
    const p = probeMap.get(r.id as WorkerHarnessId)
    return p?.readiness === 'ready' ? { ...r, measuredStatus: 'verified' } : r
  })

  return (
    <section className="gov-section" data-testid="harness-parity-matrix">
      <div className="gov-section-head">
        <h3 className="gov-section-title">能力对等矩阵</h3>
        <span className="gov-row-sub">遵循原生零阉割与三态诚实原则：如实标注已实测、夹具验证或未测</span>
      </div>
      <div className="gov-table-wrap">
        <table className="gov-table">
          <thead>
            <tr><th>执行器</th><th>实测状态</th><th>协议栈</th><th>工具扩展</th><th>只读/角色约束</th></tr>
          </thead>
          <tbody>
            {rows.map(row => {
              const st = STATUS_LABEL[row.measuredStatus] ?? '未测'
              return (
                <tr key={row.id}>
                  <td>{row.label}</td>
                  <td><span className={`pill ${row.measuredStatus === 'verified' ? 'pill-sage' : row.measuredStatus === 'fixture_verified' ? 'pill-brass' : ''}`}>{st}</span></td>
                  <td className="mono">{row.protocol}</td>
                  <td>{row.mcpBridge}</td>
                  <td>{row.readOnlyConstraint}</td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    </section>
  )
}
