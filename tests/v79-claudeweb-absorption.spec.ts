// @vitest-environment jsdom
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { formatContextTelemetry } from '../app/src/lib/context-telemetry.ts'
import {
  canApproveWithEmptyEnter,
  canApproveWithModEnter,
  decideRulingDockAction,
  isExplicitSlashCommand,
  isImeComposing,
} from '../app/src/lib/ruling-dock.ts'
import { summarizeRun } from '../app/src/lib/turn-collapse.ts'
import type { ResolveRulingFn, RulingItem, ThreadTimelineItem } from '../app/src/types.ts'
import { cleanupWorktreeTask, mergeWorktreeTask } from '../src/runtime/worktree-delivery.ts'

const req = createRequire(join(process.cwd(), 'app', 'package.json'))
const React = req('react') as {
  createElement: (...args: unknown[]) => unknown
  useState: <T>(init: T) => [T, (next: T | ((prev: T) => T)) => void]
  act: (fn: () => void | Promise<void>) => Promise<void>
}
const ReactDOMClient = req('react-dom/client') as {
  createRoot: (el: Element) => { render: (node: unknown) => void; unmount: () => void }
}
const loadMod = <T = Record<string, unknown>>(rel: string): Promise<T> =>
  import(/* @vite-ignore */ join(process.cwd(), rel)) as Promise<T>

const temps: string[] = []
const cleanups: Array<() => void | Promise<void>> = []
const mkTmp = (prefix: string) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  temps.push(dir)
  return dir
}

beforeEach(() => { ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true })
afterEach(async () => {
  vi.restoreAllMocks()
  while (cleanups.length) await cleanups.pop()!()
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true })
})

async function mountEl(el: unknown) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = ReactDOMClient.createRoot(host)
  await React.act(async () => { root.render(el) })
  cleanups.push(async () => { await React.act(async () => { root.unmount() }); host.remove() })
  return { host, root }
}

const mkScopedToolRuling = (id = 'rl-scoped'): RulingItem => ({
  id, kind: 'tool_approval', status: 'pending', question: '允许写入 src/a.ts？',
  toolName: 'write', maxGrantScope: 'thread', createdAt: '2026-12-22T00:00:00Z',
})

const mkOnceToolRuling = (id = 'rl-once'): RulingItem => ({
  id, kind: 'tool_approval', status: 'pending', question: '允许执行 git push？',
  toolName: 'bash', maxGrantScope: 'once', createdAt: '2026-12-22T00:00:00Z',
})

const mkGateRuling = (id = 'rl-gate'): RulingItem => ({
  id, kind: 'tool_approval', status: 'pending', question: '是否放行工作流门禁？',
  toolName: 'workflow.gate', createdAt: '2026-12-22T00:00:00Z',
})

const mkAskRuling = (id = 'rl-ask'): RulingItem => ({
  id, kind: 'secretary_ask', status: 'pending', question: '选择构建方式',
  options: [{ id: 'a', label: 'A', consequence: '快速' }], createdAt: '2026-12-22T00:00:00Z',
})

describe('v7.9.9 ClaudeWeb 4-Card Absorption', () => {
  it('Card 1a: decideRulingDockAction enforces 600ms cooldown, repeat/covered/carried guards, high-risk Mod+Enter & IME', () => {
    const scoped = mkScopedToolRuling()
    const once = mkOnceToolRuling()
    const gate = mkGateRuling()
    const ask = mkAskRuling()
    const seenFresh = { rulingId: scoped.id, shownAt: 1000, carried: false }

    expect(canApproveWithEmptyEnter(scoped)).toBe(true)
    expect(canApproveWithEmptyEnter(once)).toBe(false)
    expect(canApproveWithEmptyEnter(gate)).toBe(false)
    expect(canApproveWithEmptyEnter(ask)).toBe(false)
    expect(canApproveWithModEnter(once)).toBe(true)
    expect(canApproveWithModEnter(gate)).toBe(true)
    expect(canApproveWithModEnter(ask)).toBe(false)

    expect(decideRulingDockAction(scoped, { text: '', hasAttachments: false, seen: seenFresh, now: 1300, repeat: false, modEnter: false, covered: false })).toEqual({ action: 'ignore', why: 'cooldown' })
    expect(decideRulingDockAction(scoped, { text: '', hasAttachments: false, seen: seenFresh, now: 1800, repeat: true, modEnter: false, covered: false })).toEqual({ action: 'ignore', why: 'repeat' })
    expect(decideRulingDockAction(scoped, { text: '', hasAttachments: false, seen: seenFresh, now: 1800, repeat: false, modEnter: false, covered: true })).toEqual({ action: 'ignore', why: 'covered' })
    expect(decideRulingDockAction(scoped, { text: '', hasAttachments: false, seen: seenFresh, now: 1600, repeat: false, modEnter: false, covered: false })).toEqual({ action: 'approve', grantScope: 'once' })
    expect(decideRulingDockAction(scoped, { text: '', hasAttachments: true, seen: seenFresh, now: 1600, repeat: false, modEnter: false, covered: false })).toEqual({ action: 'passthrough' })

    expect(decideRulingDockAction(once, { text: '', hasAttachments: false, seen: { rulingId: once.id, shownAt: 1000, carried: false }, now: 2000, repeat: false, modEnter: false, covered: false })).toEqual({ action: 'ignore', why: 'high_risk' })
    expect(decideRulingDockAction(once, { text: '', hasAttachments: false, seen: { rulingId: once.id, shownAt: 1000, carried: false }, now: 2000, repeat: false, modEnter: true, covered: false })).toEqual({ action: 'approve', grantScope: 'once' })
    expect(decideRulingDockAction(gate, { text: '', hasAttachments: false, seen: { rulingId: gate.id, shownAt: 1000, carried: false }, now: 2000, repeat: false, modEnter: false, covered: false })).toEqual({ action: 'ignore', why: 'high_risk' })
    expect(decideRulingDockAction(gate, { text: '', hasAttachments: false, seen: { rulingId: gate.id, shownAt: 1000, carried: false }, now: 2000, repeat: false, modEnter: true, covered: false })).toEqual({ action: 'approve' })
    expect(decideRulingDockAction(ask, { text: '', hasAttachments: false, seen: { rulingId: ask.id, shownAt: 1000, carried: false }, now: 2000, repeat: false, modEnter: true, covered: false })).toEqual({ action: 'ignore', why: 'options' })

    expect(decideRulingDockAction(scoped, { text: '先跑这个命令', hasAttachments: false, seen: { rulingId: scoped.id, shownAt: 1000, carried: true }, now: 1800, repeat: false, modEnter: false, covered: false })).toEqual({ action: 'passthrough' })
    expect(decideRulingDockAction(scoped, { text: '不要改这个文件', hasAttachments: false, seen: seenFresh, now: 1200, repeat: false, modEnter: false, covered: false })).toEqual({ action: 'reject', note: '不要改这个文件' })
    expect(decideRulingDockAction(scoped, { text: '/status', hasAttachments: false, seen: seenFresh, now: 1200, repeat: false, modEnter: false, covered: false })).toEqual({ action: 'passthrough' })
    expect(decideRulingDockAction(scoped, { text: '/usr/bin/rm', hasAttachments: false, seen: seenFresh, now: 1200, repeat: false, modEnter: false, covered: false })).toEqual({ action: 'reject', note: '/usr/bin/rm' })
    expect(isExplicitSlashCommand('/compact')).toBe(true)
    expect(isExplicitSlashCommand('/usr/bin/env')).toBe(false)

    expect(isImeComposing({ isComposing: true, keyCode: 13, key: 'Enter' })).toBe(true)
    expect(isImeComposing({ isComposing: false, keyCode: 229, key: 'Enter' })).toBe(true)
    expect(isImeComposing({ isComposing: false, keyCode: 13, key: 'Process' })).toBe(true)
    expect(isImeComposing({ isComposing: false, keyCode: 13, key: 'Enter' })).toBe(false)
  })

  it('Card 1b: mounted RichComposer + RulingDock propagates rejection note, protects carried draft & resets cooldown after modal close', async () => {
    let now = 10_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const { renderToStaticMarkup } = await loadMod<{ renderToStaticMarkup: (el: unknown) => string }>('app/node_modules/react-dom/server.js')
    const { RichComposer } = await loadMod<{ RichComposer: (p: Record<string, unknown>) => unknown }>('app/src/components/composer/RichComposer.tsx')
    const onSend = vi.fn(async () => undefined)
    const onResolve = vi.fn<ResolveRulingFn>(async () => undefined)
    const composerContext = {
      fleetLabel: '本机', activeFleetKey: '__local__', isLoopback: true, conn: 'open' as const,
      fleetEntries: [], relayNodes: [], workspaces: [], selectedWorkspaceId: undefined,
      onSelectWorkspace: vi.fn(), onSelectFleetKey: vi.fn(), onSelectRelayNode: vi.fn(),
      onOpenFleet: vi.fn(), onAddWorkspaceFolder: vi.fn(), onToast: vi.fn(),
    }

    const firstPaintHtml = renderToStaticMarkup(React.createElement(RichComposer, {
      mode: 'secretary', harnessLabel: '总秘', busy: false, canSteer: true, queuedMessages: [],
      pendingRulings: [mkScopedToolRuling('rl-first-paint')], draftValue: '预存消息', composerContext,
      onDraftChange: () => undefined, onSend, onAbort: async () => undefined,
      onSlashAction: async () => false, onHashSwitch: async () => undefined, onResolveRuling: onResolve,
    }))
    expect(firstPaintHtml).toContain('卡片出现前已写好的内容')
    expect(firstPaintHtml).not.toContain('带理由拒绝')
    expect(firstPaintHtml).not.toContain('按 Enter 附带这段理由拒绝')

    let setExternalRulings!: (next: RulingItem[]) => void
    let setExternalDraft!: (next: string) => void
    function Harness(p: { readonly initialDraft: string; readonly initialRulings: RulingItem[] }) {
      const [draft, setDraft] = React.useState(p.initialDraft)
      const [rulings, setRulings] = React.useState(p.initialRulings)
      setExternalDraft = setDraft
      setExternalRulings = setRulings
      return React.createElement(RichComposer, {
        mode: 'secretary', harnessLabel: '总秘', busy: false, canSteer: true, queuedMessages: [],
        pendingRulings: rulings, draftValue: draft, composerContext,
        onDraftChange: setDraft, onSend, onAbort: async () => undefined,
        onSlashAction: async () => false, onHashSwitch: async () => undefined, onResolveRuling: onResolve,
      })
    }

    const { host } = await mountEl(React.createElement(Harness, { initialDraft: '预存消息', initialRulings: [] }))
    const pressEnter = async (opts: { repeat?: boolean; ctrlKey?: boolean } = {}) => {
      const ta = host.querySelector('textarea') as HTMLTextAreaElement
      await React.act(async () => {
        ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...opts }))
      })
    }

    // 1. Pre-existing draft before ruling mounts is treated as carried and sent normally
    await React.act(async () => { setExternalRulings([mkScopedToolRuling('rl-1')]) })
    expect(host.textContent).toContain('卡片出现前已写好的内容')
    await pressEnter()
    expect(onSend).toHaveBeenCalledWith(expect.objectContaining({ text: '预存消息' }))
    expect(onResolve).not.toHaveBeenCalled()

    // 2. Immediately pressing Enter after draft cleared is blocked by 600ms cooldown
    now = 10_200
    await pressEnter()
    expect(onResolve).not.toHaveBeenCalled()
    expect(host.textContent).toContain('请稍候半秒')

    // 3. Modal overlay blocks Enter and resets cooldown when removed
    const modal = document.createElement('div')
    modal.className = 'modal-backdrop'
    document.body.appendChild(modal)
    cleanups.push(() => modal.remove())
    now = 11_000
    await pressEnter()
    expect(onResolve).not.toHaveBeenCalled()
    expect(host.textContent).toContain('浮层遮挡')

    modal.remove()
    await React.act(async () => { await Promise.resolve() })
    now = 11_100
    await pressEnter()
    expect(onResolve).not.toHaveBeenCalled()
    expect(host.textContent).toContain('请稍候半秒')

    // 4. Typing a reason after ruling mounts rejects with note and clears draft
    await React.act(async () => { setExternalDraft('不要改这个文件') })
    expect(host.textContent).toContain('带理由拒绝')
    await pressEnter()
    expect(onResolve).toHaveBeenCalledWith('rl-1', 'reject', false, undefined, undefined, '不要改这个文件')
    expect((host.querySelector('textarea') as HTMLTextAreaElement).value).toBe('')

    // 5. After cooldown, empty Enter approves scoped ruling
    await React.act(async () => { setExternalRulings([mkScopedToolRuling('rl-2')]) })
    now = 12_000
    await pressEnter()
    expect(onResolve).toHaveBeenCalledWith('rl-2', 'approve', false, 'once')
  })

  it('Card 2: worktree-delivery blocks in-progress MERGE_HEAD/rebase-merge via --git-path and protects dirty worktree on non-discard cleanup', async () => {
    const dir = mkTmp('v79-cw-wt-')
    const repoDir = join(dir, 'repo')
    const wtDir = join(dir, 'wt')
    mkdirSync(repoDir, { recursive: true })
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir })
    execFileSync('git', ['config', 'user.email', 'test@local'], { cwd: repoDir })
    execFileSync('git', ['config', 'user.name', 'Tester'], { cwd: repoDir })
    writeFileSync(join(repoDir, 'a.txt'), 'v1\n')
    execFileSync('git', ['add', '.'], { cwd: repoDir })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir })
    execFileSync('git', ['worktree', 'add', '-b', 'sec/tk-1', wtDir, 'main'], { cwd: repoDir })
    writeFileSync(join(wtDir, 'b.txt'), 'from-wt\n')
    execFileSync('git', ['add', '.'], { cwd: wtDir })
    execFileSync('git', ['commit', '-m', 'wt change'], { cwd: wtDir })

    const ws = { id: 'demo', repository: repoDir, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2' as const, editMode: 'worktree' as const }
    const task = { id: 'tk-1', mode: 'coding' as const, title: 'worktree guard', prompt: 'x', workspaceId: 'demo', workDir: wtDir, editMode: 'worktree' as const, branch: 'sec/tk-1', status: 'completed' as const, createdAt: new Date().toISOString() }

    // 1. Existing MERGE_HEAD in main repo blocks merge (409) and is NOT deleted
    const mergeHead = join(repoDir, '.git', 'MERGE_HEAD')
    writeFileSync(mergeHead, '0000000000000000000000000000000000000000\n')
    await expect(mergeWorktreeTask(task, ws)).rejects.toMatchObject({ statusCode: 409 })
    expect(existsSync(mergeHead)).toBe(true)
    rmSync(mergeHead)

    // 2. Linked worktree rebase-merge inside gitdir is detected via git rev-parse --git-path
    const wtRebaseMerge = resolve(wtDir, execFileSync('git', ['rev-parse', '--git-path', 'rebase-merge'], { cwd: wtDir, encoding: 'utf8' }).trim())
    mkdirSync(wtRebaseMerge, { recursive: true })
    await expect(mergeWorktreeTask(task, ws)).rejects.toMatchObject({ statusCode: 409 })
    rmSync(wtRebaseMerge, { recursive: true, force: true })

    // 3. Non-discard cleanup refuses dirty worktree (409), while discardUnmerged=true removes it
    writeFileSync(join(wtDir, 'dirty.txt'), 'keep me\n')
    await expect(cleanupWorktreeTask(task, ws, false)).rejects.toMatchObject({ statusCode: 409 })
    expect(existsSync(join(wtDir, 'dirty.txt'))).toBe(true)

    const cleaned = await cleanupWorktreeTask(task, ws, true)
    expect(cleaned).toMatchObject({ ok: true, removed: true })
    expect(existsSync(wtDir)).toBe(false)
  })

  it('Card 3: check-repo-guards.mjs flags DESIGN.md anti-patterns and passes clean tokens-based app/src fixtures', () => {
    const dir = mkTmp('v79-cw-guards-')
    const appSrc = join(dir, 'app-src')
    const stylesDir = join(appSrc, 'styles')
    mkdirSync(stylesDir, { recursive: true })
    const ledgerPath = join(dir, 'ledger.md')
    writeFileSync(ledgerPath, [
      '# Ledger',
      '## [MECH-901] Test guard',
      '- **状态**: active',
      '- **动作**: Add',
      '- **来源**: unit test',
      '- **根因契约**: contract',
      '- **提升了什么**: coverage',
      '- **损害与代价**: none',
      '- **证伪单测**: `tests/v79-claudeweb-absorption.spec.ts`',
      '- **淘汰条件**: never',
    ].join('\n'))
    writeFileSync(join(stylesDir, 'tokens.css'), ':root { --ink: #1f1e1c; }\n')
    writeFileSync(join(stylesDir, 'ok.css'), '.a { color: var(--ink); transition: color 140ms ease; }\n')
    writeFileSync(join(appSrc, 'ok.tsx'), 'export const Ok = () => <div className="a">ok</div>\n')

    const cleanRes = spawnSync(process.execPath, ['scripts/check-repo-guards.mjs', `--ledger=${ledgerPath}`, `--app-src=${appSrc}`], { encoding: 'utf8' })
    expect(cleanRes.status).toBe(0)

    writeFileSync(join(appSrc, 'bad.ts'), 'export function ping() { window.alert("no"); return "#0d0f12"; }\n')
    writeFileSync(join(stylesDir, 'bad.css'), '.bad { transition: all 140ms; color: #3b82f6; border-color: #123456; }\n')
    const badRes = spawnSync(process.execPath, ['scripts/check-repo-guards.mjs', `--ledger=${ledgerPath}`, `--app-src=${appSrc}`], { encoding: 'utf8' })
    expect(badRes.status).toBe(1)
    expect(badRes.stderr).toContain('FORBIDDEN_DIALOG')
    expect(badRes.stderr).toContain('FORBIDDEN_TRANSITION_ALL')
    expect(badRes.stderr).toContain('FORBIDDEN_COLD_PALETTE')
    expect(badRes.stderr).toContain('RAW_HEX_IN_STYLES')
  })

  it('Card 4: summarizeRun surfaces failures first, TurnCollapseGroup preserves inner state via hidden, and context-telemetry distinguishes 0% vs undefined cacheRead', async () => {
    const items: Extract<ThreadTimelineItem, { kind: 'reasoning' | 'tool_call' }>[] = [
      { id: 't1', kind: 'tool_call', createdAt: '2026-12-22T00:00:00Z', name: 'read', category: 'read', status: 'completed', durationMs: 12, inputPreview: '{"path":"a.ts"}' },
      { id: 't2', kind: 'tool_call', createdAt: '2026-12-22T00:00:01Z', name: 'bash', category: 'bash', status: 'failed', durationMs: 30, outputPreview: 'exit 1' },
    ]
    const stats = summarizeRun(items)
    expect(stats.hasFailed).toBe(true)
    expect(stats.detail).toBe('失败 1 · 读 1 · 命令 1')

    const { TurnCollapseGroup } = await loadMod<{ TurnCollapseGroup: unknown }>('app/src/components/timeline/TurnCollapseGroup.tsx')
    const { host } = await mountEl(React.createElement(TurnCollapseGroup, { items }))
    const groupTrigger = host.querySelector('.turn-collapse-trigger') as HTMLButtonElement
    const body = host.querySelector('.turn-collapse-body') as HTMLDivElement
    expect(body.hidden).toBe(true)

    await React.act(async () => { groupTrigger.click() })
    expect(body.hidden).toBe(false)
    const innerTrigger = body.querySelector('.disclosure-trigger') as HTMLButtonElement
    await React.act(async () => { innerTrigger.click() })
    expect(body.querySelector('.disclosure-card')?.classList.contains('is-open')).toBe(true)

    // Collapsing keeps DOM and preserves inner ToolCallCard expanded state
    await React.act(async () => { groupTrigger.click() })
    expect(body.hidden).toBe(true)
    await React.act(async () => { groupTrigger.click() })
    expect(body.hidden).toBe(false)
    expect(body.querySelector('.disclosure-card')?.classList.contains('is-open')).toBe(true)

    const coldZero = formatContextTelemetry({ input: 25_000, output: 1000, cacheRead: 0, total: 26_000 })
    expect(coldZero?.label).toBe('26k · 缓存 0%')
    expect(coldZero?.cachePct).toBe(0)
    expect(coldZero?.title).toContain('暂未命中提示缓存')

    const unmeasuredCache = formatContextTelemetry({ input: 25_000, output: 1000, total: 26_000 })
    expect(unmeasuredCache?.label).toBe('26k tok')
    expect(unmeasuredCache?.cachePct).toBeUndefined()
  })
})
