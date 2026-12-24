import { describe, expect, it } from 'vitest'
import { buildTopbarIslandModel, type IslandPulseLike } from '../app/src/lib/topbar-island.ts'
import type { RulingItem, TaskRecord, ThreadRecord, WorkflowRunRecord } from '../app/src/types.ts'

const makeThread = (over: Partial<ThreadRecord> & { id: string }): ThreadRecord => ({
  title: over.id,
  harness: 'pi',
  editMode: 'worktree',
  workDir: '/tmp/repo',
  status: 'running',
  canSteer: true,
  createdAt: '2026-12-24T00:00:00.000Z',
  updatedAt: '2026-12-24T00:00:00.000Z',
  ...over,
})

const makeTask = (over: Partial<TaskRecord> & { id: string }): TaskRecord => ({
  title: over.id,
  mode: 'coding',
  status: 'running',
  workDir: '/tmp/repo',
  createdAt: '2026-12-24T00:00:00.000Z',
  ...over,
})

const makeRuling = (over: Partial<RulingItem> & { id: string }): RulingItem => ({
  status: 'pending',
  question: '确认继续？',
  createdAt: '2026-12-24T00:00:00.000Z',
  ...over,
})

const makeRun = (over: Partial<WorkflowRunRecord> & { id: string }): WorkflowRunRecord => ({
  recipeId: 'rec-1',
  recipeName: '发布前检查',
  input: 'check',
  status: 'waiting_gate',
  currentStepIndex: 0,
  steps: [{ id: 'st-1', kind: 'gate', label: '**人工拍板** `dist` 产物', status: 'waiting_gate', rulingId: 'r-gate-1', gateNote: '请核对 **semver** 与 `CHANGELOG`' }],
  createdAt: '2026-12-24T00:00:00.000Z',
  updatedAt: '2026-12-24T00:00:00.000Z',
  ...over,
})

const makePulse = (over: Partial<IslandPulseLike> & { key: string; targetId: string }): IslandPulseLike => ({
  kind: 'thread',
  title: over.targetId,
  actionLabel: '运行中',
  elapsedSec: 60,
  tone: 'running',
  ...over,
})

describe('buildTopbarIslandModel', () => {
  it('returns empty model for empty inputs', () => {
    const model = buildTopbarIslandModel({ rulings: [], threads: [], tasks: [] })
    expect(model).toEqual({
      rulings: [],
      gates: [],
      attentionRows: [],
      totalQuickCount: 0,
      stalledCount: 0,
      hiddenCount: 0,
      extraInboxCount: 0,
    })
  })

  it('redacts embedded th-/tk- IDs in questions while preserving tool_approval inputSummary verbatim', () => {
    const threads = [
      makeThread({ id: 'th-100', title: '登录超时修复' }),
      makeThread({ id: 'th-raw', title: 'th-raw' }),
    ]
    const tasks = [
      makeTask({ id: 'tk-200', title: '构建前端产物' }),
      makeTask({ id: 'tk-raw', title: 'tk-raw' }),
    ]
    const rulings = [
      makeRuling({
        id: 'r-1',
        kind: 'tool_approval',
        toolName: 'bash',
        taskId: 'th-100',
        question: '会话 th-100 关联任务 tk-200 与未知 tk-999 / th-999 请求执行命令',
        inputSummary: 'cat /tmp/tk-200.log && echo `ok`',
        maxGrantScope: 'thread',
      }),
      makeRuling({
        id: 'r-2',
        kind: 'secretary_ask',
        taskId: 'th-raw',
        question: '来自 th-raw 的提问',
        options: [{ id: 'opt-a', label: '方案 A', consequence: '最快', recommended: true }],
      }),
      makeRuling({
        id: 'r-3',
        status: 'resolved',
        question: '已解决的裁决不应出现',
      }),
    ]

    const model = buildTopbarIslandModel({ rulings, threads, tasks })
    expect(model.rulings).toHaveLength(2)
    expect(model.rulings[0]).toMatchObject({
      id: 'r-1',
      kind: 'tool_approval',
      toolName: 'bash',
      question: '会话 登录超时修复 关联任务 构建前端产物 与未知 后台任务 / 工位会话 请求执行命令',
      inputSummary: 'cat /tmp/tk-200.log && echo `ok`',
      maxGrantScope: 'thread',
      source: { kind: 'thread', id: 'th-100', title: '登录超时修复' },
    })
    expect(model.rulings[1]).toMatchObject({
      id: 'r-2',
      kind: 'secretary_ask',
      question: '来自 工位会话 的提问',
      source: { kind: 'thread', id: 'th-raw', title: '工位会话' },
    })
    expect(model.rulings[1]!.options).toHaveLength(1)
  })

  it('deduplicates workflow.gate rulings against waitingGates and converts orphan gate rulings cleanly', () => {
    const workflowRuns = [makeRun({ id: 'run-1' })]
    const rulings = [
      makeRuling({
        id: 'r-gate-1',
        toolName: 'workflow.gate',
        question: '重复的门禁裁决',
        inputSummary: '不应重复',
      }),
      makeRuling({
        id: 'r-gate-orphan',
        toolName: 'workflow.gate',
        question: '请确认 **tk-missing** 的 `上线门禁`',
        inputSummary: '检查 **覆盖率** 与 `lint`',
      }),
    ]

    const model = buildTopbarIslandModel({ rulings, threads: [], tasks: [], workflowRuns })
    expect(model.rulings).toHaveLength(0)
    expect(model.gates).toHaveLength(2)
    expect(model.gates[0]).toEqual({
      key: 'run-1:st-1',
      rulingId: 'r-gate-1',
      recipeLabel: '发布前检查',
      stepTitle: '人工拍板 dist 产物',
      gateNote: '请核对 semver 与 CHANGELOG',
    })
    expect(model.gates[1]).toEqual({
      key: 'ruling-r-gate-orphan',
      rulingId: 'r-gate-orphan',
      recipeLabel: '工作流门禁',
      stepTitle: '请确认 后台任务 的 上线门禁',
      gateNote: '检查 覆盖率 与 lint',
    })
  })

  it('collects thread, task, and stalled attention rows without duplicating ruled or covered items', () => {
    const threads = [
      makeThread({ id: 'th-err', title: '数据库迁移', status: 'error', lastError: '连接 tk-404 失败' }),
      makeThread({ id: 'th-boss', title: '接口重构', status: 'idle', lastReport: { turnId: 't1', at: '2026-12-24T00:00:00.000Z', origin: 'persistent', status: 'completed', brief: '请老板确认 th-err 方案', needsBoss: true } }),
      makeThread({ id: 'th-ruled', title: '已被裁决覆盖', status: 'waiting_approval' }),
      makeThread({ id: 'th-unruled', title: '未覆盖审批', status: 'waiting_approval' }),
    ]
    const tasks = [
      makeTask({ id: 'tk-fail', title: '单测任务', status: 'failed', error: 'Error (502): {"message":"bad gateway for tk-404"}' }),
      makeTask({ id: 'tk-quota', title: '配额任务', status: 'waiting_quota' }),
      makeTask({ id: 'tk-ruled', title: '已覆盖任务', status: 'waiting_approval' }),
    ]
    const rulings = [
      makeRuling({ id: 'r-th', taskId: 'th-ruled', question: '审批 th-ruled' }),
      makeRuling({ id: 'r-tk', taskId: 'tk-ruled', question: '审批 tk-ruled' }),
    ]
    const livePulseItems: IslandPulseLike[] = [
      makePulse({ key: 'p-covered-ruling', targetId: 'th-ruled', stalled: { quietSec: 90, cause: 'model', label: '无输出', detail: '已被裁决覆盖' } }),
      makePulse({ key: 'p-covered-attn', targetId: 'th-err', stalled: { quietSec: 80, cause: 'model', label: '无输出', detail: '已被异常覆盖' } }),
      makePulse({ key: 'p-stalled', targetId: 'th-slow', title: 'th-slow', stalled: { quietSec: 45, cause: 'tool', label: '工具卡顿', detail: '等待 bash 返回' } }),
    ]

    const model = buildTopbarIslandModel({
      rulings,
      threads,
      tasks,
      livePulseItems,
      maxAttentionRows: 10,
      focusBadgeCount: 9,
    })

    expect(model.attentionRows.map(r => `${r.kind}:${r.targetId}:${r.badgeTone}`)).toEqual([
      'thread:th-err:rust',
      'thread:th-boss:brass',
      'thread:th-unruled:brass',
      'task:tk-fail:rust',
      'task:tk-quota:brass',
      'stalled:th-slow:brass',
    ])
    expect(model.attentionRows[0]!.detail).toBe('连接 后台任务 失败')
    expect(model.attentionRows[1]!.detail).toBe('请老板确认 数据库迁移 方案')
    expect(model.attentionRows[3]!.detail).toContain('上游接口异常 (502)：bad gateway for 后台任务')
    expect(model.attentionRows[5]).toMatchObject({
      badgeLabel: '慢响应 45s',
      title: '工位会话',
      detail: '等待 bash 返回',
    })
    expect(model.stalledCount).toBe(3)
    // coveredInboxCount = 0 gates + 2 rulings + 5 non-stalled attention = 7
    expect(model.extraInboxCount).toBe(2)
  })

  it('truncates action cards and attention rows while reporting accurate hiddenCount', () => {
    const workflowRuns = [
      makeRun({ id: 'run-1', steps: [{ id: 's1', kind: 'gate', label: 'Gate 1', status: 'waiting_gate' }] }),
      makeRun({ id: 'run-2', steps: [{ id: 's2', kind: 'gate', label: 'Gate 2', status: 'waiting_gate' }] }),
    ]
    const rulings = [
      makeRuling({ id: 'r-1', question: 'Q1' }),
      makeRuling({ id: 'r-2', question: 'Q2' }),
      makeRuling({ id: 'r-3', question: 'Q3' }),
    ]
    const threads = [
      makeThread({ id: 'th-1', title: 'T1', status: 'error' }),
      makeThread({ id: 'th-2', title: 'T2', status: 'error' }),
      makeThread({ id: 'th-3', title: 'T3', status: 'error' }),
      makeThread({ id: 'th-4', title: 'T4', status: 'error' }),
    ]

    const model = buildTopbarIslandModel({
      rulings,
      threads,
      tasks: [],
      workflowRuns,
      maxActionCards: 4,
      maxAttentionRows: 3,
      focusBadgeCount: 5,
    })

    expect(model.gates).toHaveLength(2)
    expect(model.rulings).toHaveLength(2)
    expect(model.attentionRows).toHaveLength(3)
    expect(model.totalQuickCount).toBe(9)
    expect(model.hiddenCount).toBe(2)
    expect(model.extraInboxCount).toBe(0)
  })

  it('sanitizes embedded th-/tk- IDs inside thread/task titles, falls back on empty stalled title, and omits grantLabel', () => {
    const threads = [
      makeThread({ id: 'th-emb', title: '续接 th-100 排查', status: 'error', lastError: '失败' }),
    ]
    const tasks = [
      makeTask({ id: 'tk-emb', title: '排查 tk-404 超时', status: 'failed', error: 'timeout' }),
    ]
    const rulings = [
      makeRuling({ id: 'r-emb', taskId: 'tk-emb', grantLabel: 'unused', question: '请看 tk-emb 详情' }),
    ]
    const livePulseItems: IslandPulseLike[] = [
      makePulse({ key: 'p-empty-th', kind: 'thread', targetId: 'th-empty', title: '   ', stalled: { quietSec: 20, cause: 'model', label: '等待', detail: '无输出' } }),
      makePulse({ key: 'p-empty-tk', kind: 'task', targetId: 'tk-empty', title: '', stalled: { quietSec: 25, cause: 'tool', label: '等待', detail: '卡住' } }),
    ]

    const model = buildTopbarIslandModel({ rulings, threads, tasks, livePulseItems, maxAttentionRows: 10 })
    expect('grantLabel' in model.rulings[0]!).toBe(false)
    expect(model.rulings[0]!.question).toBe('请看 排查 后台任务 超时 详情')
    expect(model.rulings[0]!.source?.title).toBe('排查 后台任务 超时')
    expect(model.attentionRows.find(r => r.targetId === 'th-emb')?.title).toBe('续接 工位会话 排查')
    expect(model.attentionRows.find(r => r.targetId === 'tk-emb')?.title).toBe('排查 后台任务 超时')
    expect(model.attentionRows.find(r => r.targetId === 'th-empty')?.title).toBe('工位会话')
    expect(model.attentionRows.find(r => r.targetId === 'tk-empty')?.title).toBe('后台任务')
  })
})
