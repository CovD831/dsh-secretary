import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = process.cwd()
const readGov = (name: string) => readFileSync(join(ROOT, 'app/src/components/governance', name), 'utf8')

function nonEmptyLines(src: string): string[] {
  return src.split('\n').filter(l => l.trim().length > 0)
}

function commentRatio(src: string): number {
  const lines = nonEmptyLines(src)
  const comments = lines.filter(l => /^\s*(\/\/|\/\*|\*)/.test(l)).length
  return lines.length === 0 ? 0 : comments / lines.length
}

describe('Phase 2 W6 / v87: Governance modal & memory/guardrails de-jargonization', () => {
  it('GovernanceModal preserves GovTabId union and reorders tabs with human labels', () => {
    const src = readGov('GovernanceModal.tsx')
    expect(src).toContain("export type GovTabId = 'recipes' | 'modules' | 'connectors' | 'memory' | 'settings'")
    const order = ['记忆', '护栏与习惯', '工作流配方', '连接器', '模型与仓库']
    const positions = order.map(label => src.indexOf(label))
    for (let i = 0; i < positions.length; i++) {
      expect(positions[i]).toBeGreaterThan(-1)
      const prev = positions[i - 1]
      if (i > 0 && prev !== undefined) expect(positions[i]).toBeGreaterThan(prev)
    }
  })

  it('MemoryTab & MemoryAdvancedDrawer use human labels, drop raw git revert jargon, and keep pending/asked filter', () => {
    const mainSrc = readGov('MemoryTab.tsx')
    const drawerSrc = readGov('MemoryAdvancedDrawer.tsx')
    const combined = `${mainSrc}\n${drawerSrc}`

    expect(mainSrc).toContain("a.status === 'pending' || a.status === 'asked'")
    expect(mainSrc).not.toContain("a.status === 'open'")
    expect(mainSrc).not.toMatch(/>\s*保存/)
    for (const label of ['事实与背景', '习惯偏好', '项目档案', '经验规律']) {
      expect(combined).toContain(label)
    }
    for (const badge of ['记忆冲突', '待确认判断', '待核实', '新习惯建议']) {
      expect(mainSrc).toContain(badge)
    }
    expect(mainSrc).toContain('待你确认（')
    for (const heading of ['维护与高级诊断', '自动整理与巩固', '测试记忆召回', '恢复历史版本（', '恢复到此版本前', '确认恢复']) {
      expect(drawerSrc).toContain(heading)
    }
    expect(combined).not.toContain('7 层')
    expect(combined).not.toContain('M1–M6')
    expect(combined).not.toContain('git revert')
  })

  it('ModulesTab de-jargonizes hook headings and collapses create/eval/host_scope_only inside <details>', () => {
    const src = readGov('ModulesTab.tsx')
    for (const label of ['启动前提醒', '执行前拦阻', '执行后检查', '交付前把关', '内置能力扩展']) {
      expect(src).toContain(label)
    }
    expect(src).toContain('生效中')
    expect(src).toContain('自建')
    const detailsStart = src.indexOf('<details className="gov-details"')
    expect(detailsStart).toBeGreaterThan(-1)
    expect(src.indexOf('<summary>高级规则、新建与回放验证</summary>', detailsStart)).toBeGreaterThan(detailsStart)
    expect(src.indexOf('<ModuleCreateForm', detailsStart)).toBeGreaterThan(detailsStart)
    expect(src.indexOf('<ModulesEvalPanel', detailsStart)).toBeGreaterThan(detailsStart)
    expect(src.indexOf("capFilter === 'host_scope_only'", detailsStart)).toBeGreaterThan(detailsStart)
  })

  it('All modified governance files respect <= 300 non-empty lines, <= 15% comments, zero inline styles and hex colors', () => {
    const limits: Record<string, number> = {
      'GovernanceModal.tsx': 300,
      'MemoryTab.tsx': 225,
      'MemoryAdvancedDrawer.tsx': 195,
      'ConnectorsTab.tsx': 185,
      'SettingsVaultPanel.tsx': 235,
      'VaultItemModal.tsx': 225,
      'ConnectorConnectModal.tsx': 235,
      'ConnectorShapeFields.tsx': 245,
      'ModulesTab.tsx': 280,
    }
    for (const [file, maxLines] of Object.entries(limits)) {
      const src = readGov(file)
      expect(nonEmptyLines(src).length).toBeLessThanOrEqual(maxLines)
      expect(commentRatio(src)).toBeLessThanOrEqual(0.15)
      expect(src).not.toMatch(/style\s*=|style=\{\{|cssText/)
      expect(src).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
    }
  })
})
