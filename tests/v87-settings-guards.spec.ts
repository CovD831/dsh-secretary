import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

const tmpDirs: string[] = []

function makeFixture(): { readonly appSrc: string; readonly govDir: string; readonly stylesDir: string; readonly ledgerPath: string } {
  const dir = mkdtempSync(join(tmpdir(), 'v87-settings-guards-'))
  tmpDirs.push(dir)
  const appSrc = join(dir, 'app-src')
  const govDir = join(appSrc, 'components', 'governance')
  const stylesDir = join(appSrc, 'styles')
  mkdirSync(govDir, { recursive: true })
  mkdirSync(stylesDir, { recursive: true })
  const ledgerPath = join(dir, 'ledger.md')
  writeFileSync(ledgerPath, [
    '# Ledger',
    '## [MECH-901] Fixture guard',
    '- **状态**: active',
    '- **动作**: Tighten',
    '- **来源**: unit test',
    '- **根因契约**: contract',
    '- **提升了什么**: coverage',
    '- **损害与代价**: none',
    '- **证伪单测**: `tests/v87-settings-guards.spec.ts`',
    '- **淘汰条件**: never',
  ].join('\n'))
  writeFileSync(join(stylesDir, 'tokens.css'), ':root { --ink: #1f1e1c; }\n')
  writeFileSync(join(stylesDir, 'governance.css'), '.gov-row-title { color: var(--ink); }\n')
  writeFileSync(
    join(govDir, 'GovernanceModal.tsx'),
    'export const GovernanceModal = () => <input data-testid="gov-settings-search" placeholder="搜索设置" />\n',
  )
  writeFileSync(
    join(govDir, 'SettingsRoutingPanel.tsx'),
    [
      'export const SettingsRoutingPanel = () => (',
      '  <div data-setting-id="routing-thinking">',
      '    <span className="gov-row-title">主模型<span className="pill pill-brass">默认</span><span className="pill">在线</span></span>',
      '  </div>',
      ')',
    ].join('\n'),
  )
  return { appSrc, govDir, stylesDir, ledgerPath }
}

function runGuards(ledgerPath: string, appSrc: string) {
  return spawnSync(process.execPath, ['scripts/check-repo-guards.mjs', `--ledger=${ledgerPath}`, `--app-src=${appSrc}`], { encoding: 'utf8' })
}

afterEach(() => {
  while (tmpDirs.length) rmSync(tmpDirs.pop()!, { recursive: true, force: true })
})

describe('v87 settings grammar static guards', () => {
  it('passes compliant governance fixture including pill pill-brass counted as one pill', () => {
    const fx = makeFixture()
    const res = runGuards(fx.ledgerPath, fx.appSrc)
    expect(res.status).toBe(0)
    expect(res.stdout).toContain('[check-repo-guards] OK')
  })

  it('flags GOV_CARD_GRID in tsx and css', () => {
    const fx = makeFixture()
    writeFileSync(join(fx.govDir, 'ConnectorsTab.tsx'), 'export const C = () => <div className="conn-quick-grid" />\n')
    const r1 = runGuards(fx.ledgerPath, fx.appSrc)
    expect(r1.status).toBe(1)
    expect(r1.stderr).toContain('GOV_CARD_GRID')

    const fx2 = makeFixture()
    writeFileSync(join(fx2.stylesDir, 'governance.css'), '.conn-quick-card { color: var(--ink); }\n')
    const r2 = runGuards(fx2.ledgerPath, fx2.appSrc)
    expect(r2.status).toBe(1)
    expect(r2.stderr).toContain('GOV_CARD_GRID')
  })

  it('flags GOV_DUP_SETTING_ID across governance panels', () => {
    const fx = makeFixture()
    writeFileSync(join(fx.govDir, 'SettingsPermissionsPanel.tsx'), 'export const P = () => <div data-setting-id="routing-thinking" />\n')
    const res = runGuards(fx.ledgerPath, fx.appSrc)
    expect(res.status).toBe(1)
    expect(res.stderr).toContain('GOV_DUP_SETTING_ID(routing-thinking)')
  })

  it('flags GOV_EN_PAREN_LABEL jargon in JSX labels', () => {
    const fx = makeFixture()
    writeFileSync(join(fx.govDir, 'SettingsOpsPanel.tsx'), 'export const O = () => <span>缓存预热（cacheWarming）</span>\n')
    const res = runGuards(fx.ledgerPath, fx.appSrc)
    expect(res.status).toBe(1)
    expect(res.stderr).toContain('GOV_EN_PAREN_LABEL')
  })

  it('flags GOV_EXPLICIT_SAVE_ALLOWLIST on auto-save panels', () => {
    const fx = makeFixture()
    writeFileSync(join(fx.govDir, 'MemoryTab.tsx'), 'export const M = () => <button type="button">保存</button>\n')
    const res = runGuards(fx.ledgerPath, fx.appSrc)
    expect(res.status).toBe(1)
    expect(res.stderr).toContain('GOV_EXPLICIT_SAVE_ALLOWLIST')
  })

  it('flags GOV_ROW_PILL_BUDGET with balanced nested spans (>2 pills)', () => {
    const fx = makeFixture()
    writeFileSync(
      join(fx.govDir, 'ConnectorsTab.tsx'),
      [
        'export const C = () => (',
        '  <span className="gov-row-title">',
        '    <span>GitHub</span>',
        '    <span className="pill pill-brass">A</span>',
        '    <span className="pill pill-slate">B</span>',
        '    <span className="pill">C</span>',
        '  </span>',
        ')',
      ].join('\n'),
    )
    const res = runGuards(fx.ledgerPath, fx.appSrc)
    expect(res.status).toBe(1)
    expect(res.stderr).toContain('GOV_ROW_PILL_BUDGET(3>2)')
  })

  it('flags GOV_SEARCH_PLACEHOLDER_LEN when placeholder exceeds 8 chars', () => {
    const fx = makeFixture()
    writeFileSync(
      join(fx.govDir, 'GovernanceModal.tsx'),
      'export const GovernanceModal = () => <input data-testid="gov-settings-search" placeholder="搜索全部治理设置与项目" />\n',
    )
    const res = runGuards(fx.ledgerPath, fx.appSrc)
    expect(res.status).toBe(1)
    expect(res.stderr).toContain('GOV_SEARCH_PLACEHOLDER_LEN')
  })
})
