// @vitest-environment jsdom
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { matchSlashCommands } from '../app/src/components/composer/composer-commands.ts'
import { formatBrowserCheckFeedback, formatContextTelemetry } from '../app/src/lib/context-telemetry.ts'
import { consumeGovSubTab, requestGovSubTab } from '../app/src/lib/gov-deep-link.ts'
import type { ApprovalGrant, DoctorReport, RulingItem, TaskRecord, ThreadRecord } from '../app/src/types.ts'

type DiscoveredSkillView = {
  readonly name: string
  readonly description: string
  readonly dir: string
  readonly filePath: string
  readonly source: 'workspace' | 'managed' | 'imported'
  readonly enabled: boolean
  readonly disableModelInvocation: boolean
}

type PublicMcpServerView = {
  readonly name: string
  readonly transport: 'stdio' | 'http'
  readonly envMasked: Readonly<Record<string, string>>
  readonly headersMasked: Readonly<Record<string, string>>
  readonly enabled: boolean
  readonly exposure: 'codemode' | 'deferred' | 'direct' | 'hidden'
}

const req = createRequire(join(process.cwd(), 'app', 'package.json'))
const React = req('react') as {
  createElement: (...a: unknown[]) => unknown
  act: (fn: () => void | Promise<void>) => Promise<void>
}
const ReactDOMClient = req('react-dom/client') as {
  createRoot: (el: Element) => { render: (n: unknown) => void; unmount: () => void }
}
const loadMod = <T = Record<string, unknown>>(rel: string): Promise<T> =>
  import(/* @vite-ignore */ join(process.cwd(), rel)) as Promise<T>

const cleanups: Array<() => void | Promise<void>> = []

function installStorageStub() {
  const store = new Map<string, string>()
  const storage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, String(v)) },
    removeItem: (k: string) => { store.delete(k) },
    clear: () => { store.clear() },
    key: (i: number) => [...store.keys()][i] ?? null,
    get length() { return store.size },
  }
  Object.defineProperty(window, 'localStorage', { value: storage, configurable: true })
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true })
  return storage
}

async function mountComp(Comp: unknown, props: Record<string, unknown>) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = ReactDOMClient.createRoot(host)
  const renderWith = async (next: Record<string, unknown>) => {
    await React.act(async () => { root.render(React.createElement(Comp, next)) })
  }
  await renderWith(props)
  cleanups.push(async () => { await React.act(async () => { root.unmount() }); host.remove() })
  return { host, renderWith }
}

function jsonResp(body: unknown, status = 200) {
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  })
}

function makeThread(over: Partial<ThreadRecord> & { id: string }): ThreadRecord {
  return {
    title: over.id,
    harness: 'pi',
    editMode: 'worktree',
    workDir: '/tmp/repo',
    status: 'idle',
    canSteer: true,
    createdAt: '2026-12-21T00:00:00Z',
    updatedAt: '2026-12-21T01:00:00Z',
    ...over,
  }
}

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  installStorageStub()
  Element.prototype.scrollIntoView = vi.fn()
  Element.prototype.scrollTo = vi.fn()
})

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('v79 Phase 2 fingertip UX: telemetry, capability menu, quick cmds, browser-check, wide task diff, CmdK', () => {
  it('formats context/cache telemetry with 80% warning and formats browser-check feedback markdown', () => {
    expect(formatContextTelemetry(undefined)).toBeNull()
    expect(formatContextTelemetry({ input: 2000, output: 500, cacheRead: 8000, total: 10500, billable: 2500 }, 20000)).toEqual({
      label: '11k · 缓存 80%',
      title: '累计 10500 tok · 净计费 2500 · 缓存命中 8000 · 单任务上限 20000',
      warn: false,
      cachePct: 80,
    })
    const warned = formatContextTelemetry({ input: 50000, output: 45000, cacheRead: 5000, total: 100000, billable: 95000 }, 100000)
    expect(warned?.warn).toBe(true)
    expect(warned?.title).toContain('接近上限')

    const fb = formatBrowserCheckFeedback({
      screenshotUrl: '/api/browser-checks/bc-1.png',
      result: {
        status: 'fail',
        url: 'http://127.0.0.1:5173/',
        httpStatus: 200,
        consoleErrors: ['TypeError: x is null'],
        pageErrors: ['Uncaught Boom'],
        failedRequests: [{ url: 'http://127.0.0.1:5173/api/foo', status: 500 }],
        assertionResults: [{ assertion: { kind: 'no_horizontal_overflow' }, passed: false, detail: 'scrollWidth 420 > innerWidth 390' }],
        screenshotFile: 'bc-1.png',
        durationMs: 320,
      },
    })
    expect(fb).toContain('http://127.0.0.1:5173/')
    expect(fb).toContain('no_horizontal_overflow')
    expect(fb).toContain('TypeError: x is null')
    expect(fb).toContain('HTTP 500')
    expect(fb).toContain('bc-1.png')
  })

  it('includes enabled Skills as /skill:<name> options and excludes disabled or conflicting skills', () => {
    const skills: DiscoveredSkillView[] = [
      { name: 'vitest-helper', description: 'Run fast vitest subsets', dir: '/a', filePath: '/a/SKILL.md', source: 'workspace', enabled: true, disableModelInvocation: false },
      { name: 'hidden-skill', description: 'Should not show', dir: '/b', filePath: '/b/SKILL.md', source: 'managed', enabled: false, disableModelInvocation: false },
      { name: 'diff', description: 'Collides with built-in /diff', dir: '/c', filePath: '/c/SKILL.md', source: 'imported', enabled: true, disableModelInvocation: false },
    ]
    const allOpts = matchSlashCommands('', [], skills)
    expect(allOpts.some(o => o.value === '/skill:vitest-helper ')).toBe(true)
    expect(allOpts.some(o => o.value.includes('hidden-skill'))).toBe(false)
    expect(allOpts.some(o => o.value === '/skill:diff ')).toBe(false)

    const filtered = matchSlashCommands('vite', [], skills)
    expect(filtered.map(o => o.key)).toEqual(['/skill:vitest-helper'])
  })

  it('supports switching approvalMode, revoking grants, toggling Skills/MCP & rendering cache telemetry chip', async () => {
    const fetchMock = vi.fn((url: string) => {
      if (String(url).endsWith('/api/settings')) return jsonResp({ workspaces: [], approvalMode: 'full-trust' })
      if (String(url).includes('/api/skills/')) return jsonResp({ config: {} })
      return jsonResp({ ok: true })
    })
    vi.stubGlobal('fetch', fetchMock)

    const { ComposerCapabilityMenu, ContextTelemetryChip } = await loadMod<{
      ComposerCapabilityMenu: unknown
      ContextTelemetryChip: unknown
    }>('app/src/components/composer/ComposerCapabilityMenu.tsx')

    const revokeGrant = vi.fn(async () => undefined)
    const onSettingsChange = vi.fn()
    const onRefreshCapabilities = vi.fn()
    const onOpenGov = vi.fn()
    const grants: ApprovalGrant[] = [{
      id: 'gr-1', scope: 'persistent', grantKey: 'bash:git', label: 'Git 只读', toolName: 'bash',
      createdAt: '2026-12-21T00:00:00Z', hitCount: 2,
    }]
    const skills: DiscoveredSkillView[] = [{
      name: 'vitest-helper', description: 'desc', dir: '/tmp/sk', filePath: '/tmp/sk/SKILL.md',
      source: 'workspace', enabled: true, disableModelInvocation: false,
    }]
    const mcpServers: PublicMcpServerView[] = [{
      name: 'sqlite-ro', transport: 'stdio', envMasked: {}, headersMasked: {}, enabled: true, exposure: 'codemode',
    }]

    const { host } = await mountComp(ComposerCapabilityMenu, {
      approvalMode: 'smart-auto',
      threadId: 'th-1',
      capabilities: { skills, mcpServers, grants, onRevokeGrant: revokeGrant, onSettingsChange, onOpenGov, onRefreshCapabilities },
      onToast: vi.fn(),
    })

    const trigger = host.querySelector('[data-testid="composer-cap-btn"]') as HTMLButtonElement
    expect(trigger.textContent).toContain('智能审批 · 3')
    await React.act(async () => { trigger.click() })

    const fullTrustBtn = host.querySelector('[data-testid="cap-approval-full-trust"]') as HTMLButtonElement
    await React.act(async () => { fullTrustBtn.click() })
    expect(fetchMock).toHaveBeenCalledWith('/api/settings', expect.objectContaining({ method: 'PATCH' }))
    expect(onSettingsChange).toHaveBeenCalledWith({ workspaces: [], approvalMode: 'full-trust' })

    const revokeBtn = host.querySelector('[data-testid="cap-revoke-grant-gr-1"]') as HTMLButtonElement
    await React.act(async () => { revokeBtn.click() })
    expect(revokeGrant).toHaveBeenCalledWith('gr-1')

    const manageBtns = [...host.querySelectorAll('button')].filter(b => b.textContent?.includes('管理'))
    await React.act(async () => { (manageBtns[0] as HTMLButtonElement).click() })
    expect(consumeGovSubTab('modules')).toBe('skills')
    expect(onOpenGov).toHaveBeenCalledWith('modules')

    const chipMount = await mountComp(ContextTelemetryChip, {
      thread: makeThread({ id: 'th-1', tokens: { input: 2000, output: 1000, cacheRead: 8000, total: 11000, billable: 3000 } }),
      maxTaskTokens: 100000,
    })
    expect(chipMount.host.querySelector('[data-testid="context-telemetry-chip"]')?.textContent).toContain('11k · 缓存 80%')
  })

  it('loads and runs desktop quick commands and exposes output to composer draft', async () => {
    const fetchMock = vi.fn((url: string) => {
      if (String(url) === '/api/quick-commands') {
        return jsonResp({
          items: [{ id: 'qc-git', label: '仓库状态', kind: 'command', body: 'git status --short', createdAt: '2026-12-21T00:00:00Z' }],
        })
      }
      if (String(url) === '/api/quick-commands/qc-git/run') {
        return jsonResp({ ok: true, kind: 'command', stdout: 'M app/src/App.tsx', exitCode: 0 })
      }
      return jsonResp({ ok: true })
    })
    vi.stubGlobal('fetch', fetchMock)

    const { DesktopQuickCommandsPopover } = await loadMod<{ DesktopQuickCommandsPopover: unknown }>(
      'app/src/components/composer/DesktopQuickCommandsPopover.tsx',
    )
    const onInsertDraft = vi.fn()
    const { host } = await mountComp(DesktopQuickCommandsPopover, {
      workspaceId: 'ws-1',
      threadId: 'th-1',
      onInsertDraft,
      onSendPrompt: vi.fn(async () => undefined),
      onToast: vi.fn(),
    })

    await React.act(async () => { (host.querySelector('[data-testid="composer-quick-cmds-btn"]') as HTMLButtonElement).click() })
    expect(host.textContent).toContain('仓库状态')

    await React.act(async () => { (host.querySelector('[data-testid="qc-run-qc-git"]') as HTMLButtonElement).click() })
    expect(host.textContent).toContain('M app/src/App.tsx')

    const insertBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('引用到输入')) as HTMLButtonElement
    await React.act(async () => { insertBtn.click() })
    expect(onInsertDraft).toHaveBeenCalledWith(expect.stringContaining('M app/src/App.tsx'))
  })

  it('runs POST /api/browser-check in thread changes view and feeds errors back to thread chat', async () => {
    const fetchMock = vi.fn((url: string) => {
      if (String(url) === '/api/browser-check') {
        return jsonResp({
          screenshotUrl: '/api/browser-checks/bc-qa.png',
          result: {
            status: 'fail',
            url: 'http://127.0.0.1:5173/',
            httpStatus: 200,
            consoleErrors: ['Console boom'],
            pageErrors: [],
            failedRequests: [],
            assertionResults: [{ assertion: { kind: 'no_horizontal_overflow' }, passed: true, detail: 'ok' }],
            screenshotFile: 'bc-qa.png',
            durationMs: 210,
          },
        })
      }
      if (String(url).includes('/messages')) return jsonResp({ ok: true })
      return jsonResp({ ok: true })
    })
    vi.stubGlobal('fetch', fetchMock)

    const { BrowserCheckBar } = await loadMod<{ BrowserCheckBar: unknown }>('app/src/components/dock/BrowserCheckBar.tsx')
    const onOpenChat = vi.fn()
    const { host } = await mountComp(BrowserCheckBar, {
      thread: makeThread({ id: 'th-diff', workspaceId: 'ws-demo' }),
      onOpenChat,
      onThreadUpdated: vi.fn(),
      onToast: vi.fn(),
    })

    await React.act(async () => { (host.querySelector('[data-testid="browser-check-run"]') as HTMLButtonElement).click() })
    expect(host.querySelector('[data-testid="browser-check-result"]')?.textContent).toContain('Console boom')
    expect(host.querySelector('img.browser-check-shot')?.getAttribute('src')).toBe('/api/browser-checks/bc-qa.png')

    await React.act(async () => { (host.querySelector('[data-testid="browser-check-send-fix"]') as HTMLButtonElement).click() })
    expect(fetchMock).toHaveBeenCalledWith('/api/threads/th-diff/messages', expect.objectContaining({ method: 'POST' }))
    expect(onOpenChat).toHaveBeenCalledTimes(1)
  })

  it('expands TaskDetailPanel Diff into wide modal on click and closes on Escape', async () => {
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      if (String(url).includes('/diff')) return jsonResp({ baseBranch: 'main', totalAdditions: 2, totalDeletions: 1, files: [{ path: 'src/a.ts', status: 'M', additions: 2, deletions: 1, patch: '@@ -1 +1 @@\n-old\n+new' }] })
      return jsonResp({ canMerge: true, blockers: [], conflicts: [], behind: 0, baseBranch: 'main' })
    }))

    const { TaskDetailPanel } = await loadMod<{ TaskDetailPanel: unknown }>('app/src/components/dock/TaskDetailPanel.tsx')
    const task: TaskRecord = {
      id: 'tk-1', title: '重构路由', mode: 'coding', status: 'completed', workspaceId: 'demo',
      workDir: '/tmp/repo', editMode: 'worktree', branch: 'sec/tk-1', prompt: 'p', createdAt: '2026-12-21T00:00:00Z',
      delivery: { durationMs: 1200, changedFiles: ['src/a.ts'] },
    }
    const { host } = await mountComp(TaskDetailPanel, {
      task, workItems: [], initialTab: 'diff', initialTabSeq: 1,
      onBack: vi.fn(), onTaskUpdated: vi.fn(), onToast: vi.fn(),
    })

    await React.act(async () => { (host.querySelector('[data-testid="task-diff-expand-btn"]') as HTMLButtonElement).click() })
    expect(host.querySelector('[role="dialog"][aria-label="任务代码变更全宽审阅"]')).not.toBeNull()
    expect(host.querySelectorAll('.diff-table').length).toBe(1)

    await React.act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })) })
    expect(host.querySelector('[role="dialog"][aria-label="任务代码变更全宽审阅"]')).toBeNull()
  })

  it('indexes rulings, Doctor, Skills and MCP in CmdKModal with Governance subtab deep-links', async () => {
    const { CmdKModal } = await loadMod<{ CmdKModal: unknown }>('app/src/components/CmdKModal.tsx')
    const onOpenGov = vi.fn()
    const onOpenFocus = vi.fn()
    const onClose = vi.fn()
    const rulings: RulingItem[] = [{
      id: 'rul-1', toolName: 'bash', question: '允许推送分支', status: 'pending', createdAt: '2026-12-21T00:00:00Z',
    }]
    const skills: DiscoveredSkillView[] = [{
      name: 'skill-qa', description: 'QA helper', dir: '/sk', filePath: '/sk/SKILL.md', source: 'workspace', enabled: true, disableModelInvocation: false,
    }]
    const mcpServers: PublicMcpServerView[] = [{
      name: 'mcp-github', transport: 'http', envMasked: {}, headersMasked: {}, enabled: true, exposure: 'direct',
    }]
    const doctor: DoctorReport = {
      ok: true, tier: 'static', checkedAt: '2026-12-21T00:00:00Z',
      summary: { ok: 6, warn: 1, fail: 0 },
      checks: [{ id: 'providers/configured', tier: 'static', status: 'warn', detail: '缺模型' }],
    }

    const { host } = await mountComp(CmdKModal, {
      threads: [], rulings, skills, mcpServers, doctor,
      onClose, onSelectChannel: vi.fn(), onNewThread: vi.fn(), onImportSession: vi.fn(),
      onToggleDiff: vi.fn(), onToggleTheme: vi.fn(), onOpenFocus, onOpenGov,
    })

    expect(host.textContent).toContain('待审批 · 允许推送分支')
    expect(host.textContent).toContain('Skill · skill-qa')
    expect(host.textContent).toContain('MCP · mcp-github')
    expect(host.textContent).toContain('1 项待处理')

    const skillBtn = [...host.querySelectorAll('button.cmdk-item')].find(b => b.textContent?.includes('Skill · skill-qa')) as HTMLButtonElement
    await React.act(async () => { skillBtn.click() })
    expect(consumeGovSubTab('modules')).toBe('skills')
    expect(onOpenGov).toHaveBeenCalledWith('modules')

    requestGovSubTab({ tab: 'settings', sub: 'ops' })
    expect(consumeGovSubTab('modules')).toBeUndefined()
    expect(consumeGovSubTab('settings')).toBe('ops')
  })
})
