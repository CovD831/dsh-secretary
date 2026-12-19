import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { computeFocusBadge, computeInboxTotalBadge } from '../app/src/lib/focus-count.ts'
import type { EvalProposalItem, MemoryAttentionView, RulingItem, TaskRecord, WorkspaceDef } from '../app/src/types.ts'

const ROOT = process.cwd()
const readRel = (rel: string) => readFileSync(join(ROOT, rel), 'utf8')
const loadMod = <T = Record<string, unknown>>(rel: string): Promise<T> => import(/* @vite-ignore */ join(ROOT, rel)) as Promise<T>

function findEls(node: unknown, pred: (el: { type: unknown; props: Record<string, unknown> }) => boolean): Array<{ type: unknown; props: Record<string, unknown> }> {
  if (!node || typeof node !== 'object') return []
  if (Array.isArray(node)) return node.flatMap(n => findEls(n, pred))
  const el = node as { type?: unknown; props?: Record<string, unknown> }
  const hit = el.props && pred({ type: el.type, props: el.props }) ? [{ type: el.type, props: el.props }] : []
  return el.props?.children ? [...hit, ...findEls(el.props.children, pred)] : hit
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('W1 packet-d: badges, secretary_ask options, focus status & M6 conflict labels', () => {
  it('1. computeInboxTotalBadge aggregates focusBadge + attentionTasks + visible proposal (honoring secBusy)', () => {
    const attention: MemoryAttentionView[] = [
      { id: 'a1', kind: 'conflict', status: 'pending', question: 'conflict 1' },
      { id: 'a2', kind: 'verification', status: 'pending', question: 'verify 1' },
    ]
    const proposals: EvalProposalItem[] = [
      { kind: 'deposit_candidate', key: 'k1', evidenceCount: 3, summary: 'guard proposal' },
    ]
    const base = {
      rulings: [{ id: 'r1', status: 'pending', question: 'allow?', createdAt: 't' } satisfies RulingItem],
      watches: [],
      threads: [],
      runs: [],
      attentionTasks: 2,
      memoryAttention: attention,
      evalProposals: proposals,
    }
    expect(computeFocusBadge(base)).toBe(2)
    expect(computeInboxTotalBadge({ ...base, secBusy: false })).toBe(5)
    expect(computeInboxTotalBadge({ ...base, secBusy: true })).toBe(4)
  })

  it('1b. App/Mobile shells align focus badge, forward memoryAttention & proposals, and handle memory SSE', async () => {
    const appSrc = readRel('app/src/App.tsx')
    const shellSrc = readRel('app/src/components/mobile/MobileWorkbenchShell.tsx')
    const screenSrc = readRel('app/src/components/mobile/MobileFocusScreen.tsx')
    const hookSrc = readRel('app/src/hooks/useWorkbenchData.ts') + '\n' + readRel('app/src/hooks/workbench-bus-events.ts')

    expect(appSrc).toContain('computeInboxTotalBadge')
    expect(appSrc).toContain('memoryAttention={wb.memoryAttention}')
    expect(appSrc).toContain('evalProposals={wb.evalProposals}')
    expect(appSrc).toContain('onResolveMemoryAttention={wb.resolveMemoryAttention}')
    expect(appSrc).toContain('onAdoptProposal={handleAdoptProposal}')
    expect(shellSrc).toContain('memoryAttention={props.memoryAttention}')
    expect(shellSrc).toContain('evalProposals={props.evalProposals}')
    expect(shellSrc).toContain('focusBadgeCount={props.focusBadgeCount}')
    expect(screenSrc).toContain('memoryAttention={props.memoryAttention}')
    expect(screenSrc).toContain('evalProposals={props.evalProposals}')
    expect(screenSrc).not.toContain('待拍板 ({props.rulings.length})')
    expect(hookSrc).toMatch(/memory\.updated|memory\.dream\.completed|memory\.attention\.updated/)
    expect(hookSrc.indexOf('const refreshMemoryInbox')).toBeLessThan(hookSrc.indexOf('connectSse({'))

    const React = (await loadMod<{ default: { createElement: (c: unknown, p: unknown) => unknown } }>('app/node_modules/react/index.js')).default
    const { renderToStaticMarkup } = await loadMod<{ renderToStaticMarkup: (el: unknown) => string }>('app/node_modules/react-dom/server.js')
    const { MobileFocusScreen } = await loadMod<{ MobileFocusScreen: unknown }>('app/src/components/mobile/MobileFocusScreen.tsx')

    const html = renderToStaticMarkup(
      React.createElement(MobileFocusScreen, {
        rulings: [], grants: [], watches: [], threads: [], tasks: [], workItems: [], workflowRuns: [], workspaces: [],
        selectedTaskId: null, focusBadgeCount: 3,
        memoryAttention: [{ id: 'm1', kind: 'conflict', status: 'pending', question: '记忆冲突 Q' }],
        evalProposals: [{ kind: 'deposit_candidate', key: 'p1', evidenceCount: 4, summary: '新增护栏建议' }],
        secBusy: false, onSelectTask: () => undefined, onResolveRuling: async () => undefined, onRevokeGrant: async () => undefined,
        onOpenThread: () => undefined, onTaskUpdated: () => undefined, onFocusRefresh: () => undefined, onWorkflowRefresh: () => undefined,
        onPrecipitateDraft: () => undefined, onToast: () => undefined,
      }),
    )
    expect(html).toContain('待拍板 (3)')
    expect(html).toContain('记忆冲突 Q')
    expect(html).toContain('新增护栏建议')
  })

  it('2. secretary_ask renders RulingOptions across RulingDock, MobileComposer & FocusInboxPanel, and sends selectedOptionId', async () => {
    const React = (await loadMod<{ default: { createElement: (c: unknown, p: unknown) => unknown } }>('app/node_modules/react/index.js')).default
    const { renderToStaticMarkup } = await loadMod<{ renderToStaticMarkup: (el: unknown) => string }>('app/node_modules/react-dom/server.js')
    const { RulingOptions } = await loadMod<{ RulingOptions: (p: unknown) => unknown }>('app/src/components/composer/RulingOptions.tsx')
    const { RulingDock } = await loadMod<{ RulingDock: (p: unknown) => unknown }>('app/src/components/composer/RulingDock.tsx')
    const { MobileComposer } = await loadMod<{ MobileComposer: unknown }>('app/src/components/mobile/MobileComposer.tsx')
    const { FocusInboxPanel } = await loadMod<{ FocusInboxPanel: unknown }>('app/src/components/dock/FocusInboxPanel.tsx')
    const { api } = await loadMod<{ api: { resolveRuling: (...args: unknown[]) => Promise<unknown> } }>('app/src/lib/api.ts')

    const askRuling: RulingItem = {
      id: 'rl-ask-1',
      kind: 'secretary_ask',
      status: 'pending',
      question: '先跑灰度还是直接全量？',
      options: [
        { id: 'canary', label: '先跑灰度', consequence: '仅影响 5% 流量', recommended: true },
        { id: 'all', label: '直接全量', consequence: '立即全量生效' },
      ],
      createdAt: '2026-12-18T00:00:00Z',
    }

    const onSelect = vi.fn()
    const optTree = RulingOptions({ options: askRuling.options, onSelect })
    const buttons = findEls(optTree, el => el.type === 'button')
    expect(buttons).toHaveLength(2)
    ;(buttons[0]!.props.onClick as () => void)()
    expect(onSelect).toHaveBeenCalledWith('canary')

    const onResolve = vi.fn(async () => undefined)
    const dockTree = RulingDock({ pendingRulings: [askRuling], queuedMessages: [], onResolveRuling: onResolve })
    const optNodes = findEls(dockTree, el => el.type === RulingOptions)
    expect(optNodes).toHaveLength(1)
    ;(optNodes[0]!.props.onSelect as (id: string) => void)('canary')
    expect(onResolve).toHaveBeenCalledWith('rl-ask-1', 'approve', false, undefined, 'canary')

    const noop = async () => undefined
    const dockHtml = renderToStaticMarkup(React.createElement(RulingDock, { pendingRulings: [askRuling], queuedMessages: [], onResolveRuling: noop }))
    const mobHtml = renderToStaticMarkup(
      React.createElement(MobileComposer, {
        mode: 'secretary', harnesses: [], providers: [], workflows: [], busy: false, canSteer: true,
        queuedMessages: [], pendingRulings: [askRuling], draftValue: '', attachedFiles: [],
        onAttachedFilesChange: () => undefined, onDraftChange: () => undefined, onSend: noop, onAbort: noop,
        onSlashAction: async () => false, onResolveRuling: noop, onThreadUpdated: () => undefined, onToast: () => undefined,
      }),
    )
    const inboxHtml = renderToStaticMarkup(
      React.createElement(FocusInboxPanel, {
        rulings: [askRuling], grants: [], watches: [], threads: [], tasks: [], workflowRuns: [], workspaces: [],
        onResolveRuling: noop, onRevokeGrant: noop, onOpenThread: () => undefined, onOpenTask: () => undefined,
        onOpenWorkflows: () => undefined, onRefreshFocus: () => undefined, onRefreshWorkflows: () => undefined, onToast: () => undefined,
      }),
    )

    for (const html of [dockHtml, mobHtml, inboxHtml]) {
      expect(html).toContain('先跑灰度')
      expect(html).toContain('仅影响 5% 流量')
      expect(html).toContain('(推荐)')
      expect(html).toContain('直接全量')
      expect(html).not.toContain('允许本次')
      expect(html).not.toContain('记误拦')
    }

    const toolRuling: RulingItem = {
      id: 'rl-tool-1', kind: 'tool_approval', status: 'pending', question: '允许执行 bash？', toolName: 'bash',
      maxGrantScope: 'thread', options: [{ id: 'approve', label: '允许本次', consequence: '放行' }], createdAt: '2026-12-18T00:00:00Z',
    }
    const toolHtml = renderToStaticMarkup(React.createElement(RulingDock, { pendingRulings: [toolRuling], queuedMessages: [], onResolveRuling: noop }))
    expect(toolHtml).toContain('允许本次')
    expect(toolHtml).toContain('本会话允许')
    expect(toolHtml).toContain('记误拦')

    const fetchMock = vi.fn().mockResolvedValue({ ok: true, text: async () => '{}' })
    vi.stubGlobal('fetch', fetchMock)
    await api.resolveRuling('rl-ask-1', 'approve', undefined, undefined, undefined, 'canary')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(JSON.parse(String((fetchMock.mock.calls[0]![1] as RequestInit).body))).toEqual({ decision: 'approve', selectedOptionId: 'canary' })
  })

  it('3. FocusInboxPanel translates task status and workspace name without leaking raw running/workspaceId', async () => {
    const React = (await loadMod<{ default: { createElement: (c: unknown, p: unknown) => unknown } }>('app/node_modules/react/index.js')).default
    const { renderToStaticMarkup } = await loadMod<{ renderToStaticMarkup: (el: unknown) => string }>('app/node_modules/react-dom/server.js')
    const { FocusInboxPanel } = await loadMod<{ FocusInboxPanel: unknown }>('app/src/components/dock/FocusInboxPanel.tsx')

    const workspaces: WorkspaceDef[] = [{ id: 'ws-internal-99', repository: '/Users/dev/demo-project', baseBranch: 'main' }]
    const tasks: TaskRecord[] = [
      { id: 'tk-1', title: '修复测试', mode: 'coding', status: 'running', workspaceId: 'ws-internal-99', workDir: '/tmp', createdAt: '2026-12-18T00:00:00Z' },
      { id: 'tk-2', title: '排队任务', mode: 'readonly', status: 'queued', workDir: '/tmp', createdAt: '2026-12-18T00:00:00Z' },
    ]
    const html = renderToStaticMarkup(
      React.createElement(FocusInboxPanel, {
        rulings: [], grants: [], watches: [], threads: [], tasks, workflowRuns: [], workspaces,
        onResolveRuling: async () => undefined, onRevokeGrant: async () => undefined, onOpenThread: () => undefined,
        onOpenTask: () => undefined, onOpenWorkflows: () => undefined, onRefreshFocus: () => undefined,
        onRefreshWorkflows: () => undefined, onToast: () => undefined,
      }),
    )
    expect(html).toContain('执行中')
    expect(html).toContain('demo-project')
    expect(html).toContain('排队中')
    expect(html).not.toContain('running')
    expect(html).not.toContain('queued')
    expect(html).not.toContain('ws-internal-99')
  })

  it('4. MemoryTab labels M6 conflict actions as 采纳新提议 / 保留现行 while keeping non-conflict labels', () => {
    const memTabSrc = readRel('app/src/components/governance/MemoryTab.tsx')
    expect(memTabSrc).toContain('采纳新提议')
    expect(memTabSrc).toContain('保留现行')
    expect(memTabSrc).toMatch(/item\.kind === 'conflict'/)
  })
})
