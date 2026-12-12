/** S4 轨道 C：browserCheck 接入验收单规范化、createAcceptanceGate 确定性裁判与返工/停机分支单测。 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAcceptanceGate } from '../src/runtime/acceptance-settle.ts'
import type { BrowserCheckResult } from '../src/runtime/browser-check-types.ts'
import { normalizeAcceptanceInput, type AcceptanceReport } from '../src/runtime/work-item-acceptance.ts'
import type { WorkItemManager } from '../src/runtime/work-items.ts'
import type { TaskRecord } from '../src/runtime/worker-types.ts'

const temps: string[] = []
afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true })
})

function mkGateFixture(runBrowserCheck: () => Promise<BrowserCheckResult>) {
  const dir = mkdtempSync(join(tmpdir(), 's4-acc-browser-'))
  temps.push(dir)
  const contract = normalizeAcceptanceInput({
    items: [
      {
        id: 'ui-1',
        criterion: '首页渲染无控制台报错且无横向滚动条',
        browserCheck: { url: 'http://127.0.0.1:4330/', assertions: [{ kind: 'no_horizontal_overflow' }] },
      },
    ],
  })
  const task = {
    id: 'task-1',
    workDir: dir,
    prompt: '修复首页布局与脚本错误',
    reworkCount: 0,
  } as unknown as TaskRecord
  const recorded: AcceptanceReport[] = []
  const reworkPrompts: string[] = []
  const runDiffReview = vi.fn(async () => ({ status: 'ok' as const, verdict: 'approve' as const, findings: [] }))
  const gate = createAcceptanceGate({
    stateDir: dir,
    workItems: { recordAcceptanceReport: (_id: string, r: AcceptanceReport) => { recorded.push(r) } } as unknown as WorkItemManager,
    workItemId: 'wi-1',
    contract,
    task,
    getTask: () => task,
    patchTask: (_id, patch) => Object.assign(task, patch),
    runDiffReview,
    runBrowserCheck,
    signal: new AbortController().signal,
    now: () => new Date('2026-12-12T15:00:00Z'),
    onRework: p => reworkPrompts.push(p),
  })
  return { gate, recorded, reworkPrompts, runDiffReview }
}

describe('S4 browserCheck 验收闭环接线', () => {
  it('normalizeAcceptanceInput 放行本机回环 URL 并对非回环 URL 抛 400', () => {
    const ok = normalizeAcceptanceInput({
      items: [{ id: 'b1', criterion: '首页检查', browserCheck: { url: 'http://127.0.0.1:4330/' } }],
    })
    expect(ok.items[0]?.browserCheck?.url).toBe('http://127.0.0.1:4330/')

    let caught: unknown
    try {
      normalizeAcceptanceInput({
        items: [{ id: 'b2', criterion: '外网检查', browserCheck: { url: 'https://evil.com' } }],
      })
    } catch (e) {
      caught = e
    }
    expect(caught).toMatchObject({ statusCode: 400 })
  })

  it('browserCheck 返回 fail（含 consoleErrors、未过 no_horizontal_overflow 与截图）→ rework 且返工提示含精确错误与 URL', async () => {
    const fx = mkGateFixture(async () => ({
      status: 'fail',
      url: 'http://127.0.0.1:4330/',
      httpStatus: 200,
      consoleErrors: ['TypeError: x is undefined'],
      pageErrors: [],
      failedRequests: [],
      assertionResults: [
        { assertion: { kind: 'no_horizontal_overflow' }, passed: false, detail: 'scrollWidth 1420 > innerWidth 1280' },
      ],
      screenshotFile: 'shot-fail-1.png',
      durationMs: 320,
    }))
    const res = await fx.gate({ changedFiles: ['app/src/App.tsx'] })
    expect(res.kind).toBe('rework')
    expect(res.report.deterministic.failed).toBe(1)
    expect(res.report.items[0]?.screenshotUrl).toBe('/api/browser-checks/shot-fail-1.png')
    expect(res.report.items[0]?.browserCheckUrl).toBe('http://127.0.0.1:4330/')
    expect(fx.reworkPrompts).toHaveLength(1)
    expect(fx.reworkPrompts[0]).toContain('浏览器检查 http://127.0.0.1:4330/')
    expect(fx.reworkPrompts[0]).toContain('TypeError: x is undefined')
    expect(fx.reworkPrompts[0]).toContain('no_horizontal_overflow')
    expect(fx.runDiffReview).not.toHaveBeenCalled()
  })

  it('browserCheck 返回 pass（含截图）→ pass 且不触发独立模型裁判 runDiffReview', async () => {
    const fx = mkGateFixture(async () => ({
      status: 'pass',
      url: 'http://127.0.0.1:4330/',
      httpStatus: 200,
      consoleErrors: [],
      pageErrors: [],
      failedRequests: [],
      assertionResults: [{ assertion: { kind: 'no_horizontal_overflow' }, passed: true, detail: 'ok' }],
      screenshotFile: 'shot-pass-1.png',
      durationMs: 180,
    }))
    const res = await fx.gate({ changedFiles: ['app/src/App.tsx'] })
    expect(res.kind).toBe('pass')
    expect(res.report.deterministic.passed).toBe(1)
    expect(res.report.items[0]?.screenshotUrl).toBe('/api/browser-checks/shot-pass-1.png')
    expect(fx.runDiffReview).not.toHaveBeenCalled()
    expect(fx.reworkPrompts).toHaveLength(0)
  })

  it('browserCheck 返回 unmeasured → halt 且 haltedReason 为 unmeasured（诚实停机不返工）', async () => {
    const fx = mkGateFixture(async () => ({
      status: 'unmeasured',
      url: 'http://127.0.0.1:4330/',
      consoleErrors: [],
      pageErrors: [],
      failedRequests: [],
      assertionResults: [],
      durationMs: 50,
      reason: 'Playwright 浏览器未就绪',
    }))
    const res = await fx.gate({ changedFiles: ['app/src/App.tsx'] })
    expect(res.kind).toBe('halt')
    expect(res.report.haltedReason).toBe('unmeasured')
    expect(fx.reworkPrompts).toHaveLength(0)
    expect(fx.runDiffReview).not.toHaveBeenCalled()
  })
})
