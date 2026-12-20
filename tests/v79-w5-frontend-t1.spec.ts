// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FeedEntry, TaskRecord } from '../app/src/types.ts'

const req = createRequire(join(process.cwd(), 'app', 'package.json'))
const React = req('react') as { createElement: (...args: unknown[]) => unknown; act: (fn: () => void | Promise<void>) => Promise<void> }
const ReactDOMClient = req('react-dom/client') as { createRoot: (el: Element) => { render: (node: unknown) => void; unmount: () => void } }
const loadMod = <T = Record<string, unknown>>(rel: string): Promise<T> => import(/* @vite-ignore */ join(process.cwd(), rel)) as Promise<T>

const cleanups: Array<() => void | Promise<void>> = []
beforeEach(() => { ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true })
afterEach(async () => {
  vi.restoreAllMocks()
  while (cleanups.length) await cleanups.pop()!()
})

async function mount(el: unknown) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = ReactDOMClient.createRoot(host)
  await React.act(async () => { root.render(el) })
  cleanups.push(async () => { await React.act(async () => { root.unmount() }); host.remove() })
  return host
}

describe('Wave 5 Card C: Frontend T1 fixes (RulingDock, DeliveryBar conflict banner, TaskDiffTab reset, mobile modal CSS)', () => {
  it('1. RulingDock renders workflow.gate as plain Chinese workflow gate without raw toolName pill, backticks or 记误拦', async () => {
    const { RulingDock } = await loadMod<{ RulingDock: unknown }>('app/src/components/composer/RulingDock.tsx')
    const host = await mount(React.createElement(RulingDock, {
      pendingRulings: [{
        id: 'rl-wf-1',
        question: '[/w5-smoke · 老板确认] 是否确认分析结论？',
        toolName: 'workflow.gate',
        inputSummary: '当前仓库 `dsh-secretary` 是**个人智能秘书 / RSI 运行时**，脚本在 `package.json` 内运行，**截断测试..., C',
        status: 'pending',
        createdAt: '2026-12-20T00:00:00Z',
      }],
      queuedMessages: [],
      onResolveRuling: async () => {},
    }))
    const text = host.textContent ?? ''
    expect(text).not.toContain('workflow.gate')
    expect(text).not.toContain('记误拦')
    expect(text).not.toContain('允许本次')
    expect(text).not.toContain('`')
    expect(text).not.toContain('**')
    expect(text).toContain('个人智能秘书 / RSI 运行时')
    expect(text).toContain('工作流门禁')
    expect(text).toContain('拍板放行')
    expect(text).toContain('中止流水线')
  })

  it('2. SecretaryDeliveryBar shows persistent dismissible inline conflict error banner when merge fails', async () => {
    const fullErr = '主干已有新提交且与当前分支修改存在冲突（涉及 README.md）；已安全中止并保留原分支，请让总秘基于最新主干重新整理后再合入'
    const { api } = await loadMod<{ api: { mergeTask: (id: string) => Promise<unknown> } }>('app/src/lib/api.ts')
    vi.spyOn(api, 'mergeTask').mockRejectedValue(new Error(fullErr))
    const { SecretaryDeliveryBar } = await loadMod<{ SecretaryDeliveryBar: unknown }>('app/src/components/timeline/SecretaryDeliveryBar.tsx')
    const task: TaskRecord = {
      id: 'tk-1', title: '补齐排查说明', mode: 'coding', status: 'completed',
      workDir: '/tmp/repo', editMode: 'worktree', branch: 'sec/tk-1',
      createdAt: '2026-12-20T00:00:00Z', delivery: { changedFiles: ['README.md'] },
    }
    const entry: FeedEntry = {
      id: 'brf-1', at: '2026-12-20T00:01:00Z', role: 'secretary', kind: 'message',
      text: '已完成。', meta: { sourceTasks: [{ id: 'tk-1' }] },
    }
    const host = await mount(React.createElement(SecretaryDeliveryBar, {
      entry, taskMap: new Map([['tk-1', task]]), threadMap: new Map(),
    }))
    const mergeBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('合并回主干'))!
    await React.act(async () => { mergeBtn.click() })
    const confirmBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('确认合入?'))!
    await React.act(async () => { confirmBtn.click() })

    const errBanner = host.querySelector('.sec-delivery-err')
    expect(errBanner?.textContent).toContain('README.md')
    expect(errBanner?.textContent).toContain('已安全中止并保留原分支')
    const dismissBtn = errBanner?.querySelector('button')
    expect(dismissBtn).toBeTruthy()
    await React.act(async () => { dismissBtn?.click() })
    expect(host.querySelector('.sec-delivery-err')).toBeNull()
  })

  it('3. TaskDetailPanel switching task.id clears previous task conflict preflight immediately while loading next task', async () => {
    const { api } = await loadMod<{
      api: { getTaskDiff: (id: string) => Promise<unknown>; getTaskMergeCheck: (id: string) => Promise<unknown> }
    }>('app/src/lib/api.ts')
    vi.spyOn(api, 'getTaskDiff').mockImplementation(async (id: string) => {
      if (id === 'tk-clean') await new Promise(r => setTimeout(r, 80))
      return { files: [{ path: id === 'tk-conflict' ? 'README.md' : 'docs/006-deployment.md', additions: 1, deletions: 0, hunks: [] }] }
    })
    vi.spyOn(api, 'getTaskMergeCheck').mockImplementation(async (id: string) => {
      if (id === 'tk-clean') {
        await new Promise(r => setTimeout(r, 120))
        return { canMerge: true, baseBranch: 'v3-pi-core', behind: 0, conflicts: [], blockers: [] }
      }
      return { canMerge: false, baseBranch: 'v3-pi-core', behind: 1, conflicts: ['README.md'], blockers: ['存在 1 个合并冲突文件'] }
    })
    const { TaskDetailPanel } = await loadMod<{ TaskDetailPanel: unknown }>('app/src/components/dock/TaskDetailPanel.tsx')
    const mkTask = (id: string, title: string): TaskRecord => ({
      id, title, mode: 'coding', status: 'completed', workDir: '/tmp/repo',
      editMode: 'worktree', branch: `sec/${id}`, createdAt: '2026-12-20T00:00:00Z',
      delivery: { changedFiles: [id === 'tk-conflict' ? 'README.md' : 'docs/006-deployment.md'] },
    })

    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = ReactDOMClient.createRoot(host)
    cleanups.push(async () => { await React.act(async () => { root.unmount() }); host.remove() })

    await React.act(async () => {
      root.render(React.createElement(TaskDetailPanel, {
        task: mkTask('tk-conflict', '冲突任务'), workItems: [], initialTab: 'diff', initialTabSeq: 1,
        onBack: () => {}, onTaskUpdated: () => {}, onToast: () => {},
      }))
    })
    await React.act(async () => { await new Promise(r => setTimeout(r, 30)) })
    expect(host.textContent).toContain('README.md')
    expect(host.textContent).toContain('暂不可合并')

    await React.act(async () => {
      root.render(React.createElement(TaskDetailPanel, {
        task: mkTask('tk-clean', '干净任务'), workItems: [], initialTab: 'diff', initialTabSeq: 2,
        onBack: () => {}, onTaskUpdated: () => {}, onToast: () => {},
      }))
    })
    // Immediately after switch (before tk-clean async merge-check resolves), old conflict banner MUST be gone!
    expect(host.textContent).not.toContain('暂不可合并')
    expect(host.textContent).not.toContain('README.md')
  })

  it('4. mobile.css configures scrollable modal tabs & unclipped modal actions at <=767px', () => {
    const css = readFileSync(join(process.cwd(), 'app/src/styles/mobile.css'), 'utf8')
    expect(css).toContain('.modal-head .dock-tabs')
    expect(css).toContain('overflow-x: auto')
    expect(css).toContain('.modal-head .topbar-group')
    expect(css).toContain('flex-shrink: 0')
  })

  it('5. MemoryTab renders inline backticks as <code> and strips bold ** markers cleanly', async () => {
    const { govApi } = await loadMod<{ govApi: Record<string, (...args: unknown[]) => Promise<unknown>> }>('app/src/lib/api-gov.ts')
    vi.spyOn(govApi, 'listMemory').mockResolvedValue({
      entries: [{
        id: 'mem-m3-1',
        layer: 'm3',
        scope: 'workspace:ohs-report',
        statement: '职业卫生项目（ohs-report）跑测试统一用 Python 自带 **unittest**：`PYTHONPATH=src .venv/bin/python -m unittest discover -s tests -v`。',
        observedAt: '2026-12-20T03:06:00.000Z',
        sourceType: 'inference',
      }],
      attention: [],
      dreamer: { running: false, cursors: {} },
    })
    vi.spyOn(govApi, 'memoryMetrics').mockResolvedValue({ repeatQuestionRate: 0, totalQuestions: 0, repeatQuestions: 0, falseRecallCount: 0, weeklyCorrectedMemories: 0 })
    vi.spyOn(govApi, 'memoryHistory').mockResolvedValue({ items: [] })
    const { MemoryTab } = await loadMod<{ MemoryTab: unknown }>('app/src/components/governance/MemoryTab.tsx')
    const host = await mount(React.createElement(MemoryTab, { onMessage: () => {} }))
    await React.act(async () => { await new Promise(r => setTimeout(r, 20)) })
    const text = host.textContent ?? ''
    expect(text).toContain('PYTHONPATH=src .venv/bin/python -m unittest discover -s tests -v')
    expect(text).toContain('unittest')
    expect(text).not.toContain('`')
    expect(text).not.toContain('**')
    expect([...host.querySelectorAll('code')].some(c => c.textContent?.includes('PYTHONPATH=src .venv/bin/python -m unittest discover -s tests -v'))).toBe(true)
  })
})
