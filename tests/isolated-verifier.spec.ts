/** 隔离态对抗 diff 复核内核单测与本地假 OpenAI-completions HTTP 端到端红绿/三态实测。 */
import { execFile } from 'node:child_process'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { packageRoot } from '../src/infra/paths.ts'
import { loadDepositPackage } from '../src/judgement/deposit.ts'
import { evaluateDiffReview } from '../src/judgement/gates/diff-review.ts'
import { buildDepositExtension } from '../src/modules/deposit-runtime.ts'
import type { ModuleInvocationMetric } from '../src/modules/types.ts'
import { SettingsSchema, type Settings } from '../src/policy.ts'
import {
  classifyDiffRiskTier, parseDiffReviewOutcome, runIsolatedDiffReview,
} from '../src/runtime/isolated-verifier.ts'
import { ProviderManager } from '../src/runtime/providers.ts'

const execFileAsync = promisify(execFile)
const tempDirs: string[] = []
const servers: Server[] = []

afterEach(async () => {
  while (servers.length) {
    const srv = servers.pop()!
    srv.closeAllConnections()
    await new Promise<void>(r => srv.close(() => r()))
  }
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

function mkTmp(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

async function initSandboxRepo(root: string): Promise<string> {
  const repo = join(root, 'repo')
  mkdirSync(join(repo, 'src', 'runtime'), { recursive: true })
  writeFileSync(join(repo, 'src', 'runtime', 'sandbox.ts'), 'export function checkPath(p: string) { return Boolean(p) }\n', 'utf8')
  writeFileSync(join(repo, 'src', 'runtime', 'workers.ts'), 'export function runWorker() { return "ok" }\n', 'utf8')
  writeFileSync(join(repo, '.env'), 'SECRET_TOKEN=sk-test-topsecret1234567890\n', 'utf8')
  await execFileAsync('git', ['init', '-b', 'main'], { cwd: repo })
  await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo })
  await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: repo })
  await execFileAsync('git', ['add', 'src'], { cwd: repo })
  await execFileAsync('git', ['commit', '-m', 'init'], { cwd: repo })
  writeFileSync(
    join(repo, 'src', 'runtime', 'sandbox.ts'),
    'export function checkPath(p: string) { return Boolean(p) }\nexport function checkReadonlyGuard(p: string) { return !p.includes(".env") }\n',
    'utf8',
  )
  return repo
}

interface MockChatBody {
  model?: string
  messages?: Array<{ role?: string; content?: unknown }>
  tools?: Array<{ function?: { name?: string } }>
}

function startMockOpenAi(
  handler: (body: MockChatBody, req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ port: number; requests: MockChatBody[] }> {
  const requests: MockChatBody[] = []
  return new Promise(resolve => {
    const srv = createServer((req, res) => {
      let raw = ''
      req.on('data', chunk => { raw += chunk })
      req.on('end', () => {
        const body = JSON.parse(raw || '{}') as MockChatBody
        requests.push(body)
        handler(body, req, res)
      })
    })
    servers.push(srv)
    srv.listen(0, '127.0.0.1', () => resolve({ port: (srv.address() as { port: number }).port, requests }))
  })
}

function sendSse(res: ServerResponse, chunks: unknown[]): void {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
  for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`)
  res.write('data: [DONE]\n\n')
  res.end()
}

function textSse(model: string, text: string, tokens = { prompt: 40, completion: 20 }): unknown[] {
  return [
    { id: 'c1', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta: { role: 'assistant', content: text.slice(0, 12) }, finish_reason: null }] },
    { id: 'c1', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta: { content: text.slice(12) }, finish_reason: null }] },
    { id: 'c1', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: tokens.prompt, completion_tokens: tokens.completion, total_tokens: tokens.prompt + tokens.completion } },
  ]
}

function toolSse(model: string, callId: string, name: string, args: unknown): unknown[] {
  return [
    { id: `t-${callId}`, object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: callId, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }] },
    { id: `t-${callId}`, object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 30, completion_tokens: 10, total_tokens: 40 } },
  ]
}

async function setupProviders(stateDir: string, port: number, modelId = 'mock-verifier'): Promise<{ providers: ProviderManager; settings: Settings }> {
  const providers = await ProviderManager.create(stateDir)
  providers.upsertProvider({
    id: 'local',
    name: 'Local Mock',
    api: 'openai-completions',
    baseUrl: `http://127.0.0.1:${port}/v1`,
    apiKey: 'sk-test-verifier-key',
    models: [{ id: modelId, name: 'Mock Verifier' }],
  })
  const settings = SettingsSchema.parse({ models: { fastWorker: { provider: 'local', model: modelId } } })
  return { providers, settings }
}

describe('classifyDiffRiskTier', () => {
  it('按改动文件数、改动行数、核心高危路径与 forceElevated 精准分级', () => {
    expect(classifyDiffRiskTier({ codeChangedPaths: [], changedCodeLines: 0 })).toBe('fast')
    expect(classifyDiffRiskTier({ codeChangedPaths: [], changedCodeLines: 99, forceElevated: true })).toBe('fast')
    expect(classifyDiffRiskTier({ codeChangedPaths: ['src/utils/format.ts'], changedCodeLines: 12 })).toBe('fast')
    expect(classifyDiffRiskTier({ codeChangedPaths: ['src/utils/format.ts'], changedCodeLines: 29 })).toBe('fast')

    expect(classifyDiffRiskTier({ codeChangedPaths: ['src/a.ts', 'src/b.ts'], changedCodeLines: 4 })).toBe('elevated')
    expect(classifyDiffRiskTier({ codeChangedPaths: ['src/utils/format.ts'], changedCodeLines: 30 })).toBe('elevated')
    expect(classifyDiffRiskTier({ codeChangedPaths: ['src/runtime/sandbox.ts'], changedCodeLines: 3 })).toBe('elevated')
    expect(classifyDiffRiskTier({ codeChangedPaths: ['src/server/http-server.ts'], changedCodeLines: 1 })).toBe('elevated')
    expect(classifyDiffRiskTier({ codeChangedPaths: ['policy.ts'], changedCodeLines: 2 })).toBe('elevated')
    expect(classifyDiffRiskTier({ codeChangedPaths: ['src/utils/format.ts'], changedCodeLines: 5, forceElevated: true })).toBe('elevated')
  })
})

describe('parseDiffReviewOutcome', () => {
  it('支持裸 JSON、markdown fence 包裹 JSON 及字段归一化', () => {
    const bare = parseDiffReviewOutcome(
      '{"verdict":"approve","summary":"主入口已接入且边界完备","findings":[]}',
      'local/mock-verifier',
    )
    expect(bare).toEqual({
      status: 'ok',
      verdict: 'approve',
      summary: '主入口已接入且边界完备',
      findings: [],
      reviewerModel: 'local/mock-verifier',
    })

    const fenced = parseDiffReviewOutcome([
      '审阅时注意到了旧片段 { 注释未闭合，结论如下：',
      '```json',
      JSON.stringify({
        verdict: 'request_changes',
        summary: '新增守卫未在主入口接线',
        findings: [
          { severity: 'HIGH', file: 'src/runtime/sandbox.ts', line: 2, issue: '新守卫未接入', evidence: 'workers.ts:1 未调用' },
          { severity: 'blocker-custom', file: 'src/runtime/sandbox.ts', line: 0, issue: '次要建议', evidence: 'line 0 非正整数应丢弃' },
        ],
      }),
      '```',
      '以上为审阅结论。',
    ].join('\n'))
    expect(fenced.status).toBe('ok')
    if (fenced.status === 'ok') {
      expect(fenced.verdict).toBe('request_changes')
      expect(fenced.findings).toEqual([
        { severity: 'high', file: 'src/runtime/sandbox.ts', line: 2, issue: '新守卫未接入', evidence: 'workers.ts:1 未调用' },
        { severity: 'low', file: 'src/runtime/sandbox.ts', issue: '次要建议', evidence: 'line 0 非正整数应丢弃' },
      ])
    }

    const noFindingsField = parseDiffReviewOutcome('{"verdict":"approve"}')
    expect(noFindingsField).toEqual({ status: 'ok', verdict: 'approve', findings: [] })
  })

  it('畸形文本、非法 verdict 与非法 findings 类型诚实返回 parse-failed 绝不洗白', () => {
    expect(parseDiffReviewOutcome('').status).toBe('parse-failed')
    expect(parseDiffReviewOutcome('看起来不错，我批准这个改动！').status).toBe('parse-failed')
    expect(parseDiffReviewOutcome('{"verdict":"pass","findings":[]}').status).toBe('parse-failed')
    expect(parseDiffReviewOutcome('{"verdict":"approve","findings":"none"}').status).toBe('parse-failed')
    expect(parseDiffReviewOutcome('{"summary":"missing verdict"}').status).toBe('parse-failed')
  })
})

describe('runIsolatedDiffReview 端到端与 evaluateDiffReview 联动', () => {
  it('未配置可用模型时诚实返回 unavailable 并由 evaluateDiffReview 判 unmeasured', async () => {
    const dir = mkTmp('iv-nomodel-')
    const repo = await initSandboxRepo(dir)
    const providers = await ProviderManager.create(join(dir, 'state'))
    const outcome = await runIsolatedDiffReview({
      stateDir: join(dir, 'state'),
      providers,
      getSettings: () => SettingsSchema.parse({}),
      taskPrompt: '加固 sandbox 守卫',
      workDir: repo,
      codeChangedPaths: ['src/runtime/sandbox.ts'],
      changedPaths: ['src/runtime/sandbox.ts'],
      changedCodeLines: 2,
    })
    expect(outcome).toEqual({ status: 'unavailable', detail: '未配置独立复核模型接口' })
    const verdict = evaluateDiffReview({
      workflowRiskTier: classifyDiffRiskTier({ codeChangedPaths: ['src/runtime/sandbox.ts'], changedCodeLines: 2 }),
      codeChangedPaths: ['src/runtime/sandbox.ts'],
      changedPaths: ['src/runtime/sandbox.ts'],
      review: outcome,
    })
    expect(verdict.kind).toBe('unmeasured')
  })

  it('绿案：锁定只读工具面并返回 approve JSON → evaluateDiffReview 返回 allow', async () => {
    const dir = mkTmp('iv-green-')
    const repo = await initSandboxRepo(dir)
    const { port, requests } = await startMockOpenAi((body, _req, res) => {
      sendSse(res, textSse(body.model ?? 'mock-verifier', JSON.stringify({
        verdict: 'approve',
        summary: '改动已核查并在主入口生效',
        findings: [],
      })))
    })
    const { providers, settings } = await setupProviders(join(dir, 'state'), port)
    const outcome = await runIsolatedDiffReview({
      stateDir: join(dir, 'state'),
      providers,
      getSettings: () => settings,
      taskPrompt: '新增只读守卫并确保生效',
      workDir: repo,
      codeChangedPaths: ['src/runtime/sandbox.ts'],
      changedPaths: ['src/runtime/sandbox.ts'],
      changedCodeLines: 1,
      verifySummary: 'vitest passed',
    })
    expect(outcome.status).toBe('ok')
    if (outcome.status === 'ok') {
      expect(outcome.verdict).toBe('approve')
      expect(outcome.reviewerModel).toBe('local/mock-verifier')
    }
    const exposedTools = (requests[0]?.tools ?? []).map(t => t.function?.name).filter(Boolean).sort()
    expect(exposedTools).toEqual(['find', 'grep', 'ls', 'read'])
    expect(JSON.stringify(requests[0]?.messages)).toContain('checkReadonlyGuard')

    const verdict = evaluateDiffReview({
      workflowRiskTier: classifyDiffRiskTier({ codeChangedPaths: ['src/runtime/sandbox.ts'], changedCodeLines: 1 }),
      codeChangedPaths: ['src/runtime/sandbox.ts'],
      changedPaths: ['src/runtime/sandbox.ts'],
      review: outcome,
    })
    expect(verdict.kind).toBe('allow')
  })

  it('红案（模拟 C5 未接线 sandbox.ts）：只读查证生效、越界/.env 被拦截、锚定高危 finding → evaluateDiffReview 返回 deny', async () => {
    const dir = mkTmp('iv-red-c5-')
    const repo = await initSandboxRepo(dir)
    let callIdx = 0
    const { port, requests } = await startMockOpenAi((body, _req, res) => {
      callIdx += 1
      if (callIdx === 1) {
        sendSse(res, toolSse(body.model ?? 'mock-verifier', 'c_env', 'read', { path: '.env' }))
        return
      }
      if (callIdx === 2) {
        sendSse(res, toolSse(body.model ?? 'mock-verifier', 'c_src', 'read', { path: 'src/runtime/workers.ts' }))
        return
      }
      sendSse(res, textSse(body.model ?? 'mock-verifier', [
        '```json',
        JSON.stringify({
          verdict: 'request_changes',
          summary: '新增 checkReadonlyGuard 未接入主入口 workers.ts',
          findings: [{
            severity: 'high',
            file: 'src/runtime/sandbox.ts',
            line: 2,
            issue: '新增的 checkReadonlyGuard 未被 src/runtime/workers.ts 调用',
            evidence: 'src/runtime/workers.ts:1 仅返回 "ok"，未导入或调用 checkReadonlyGuard',
          }],
        }),
        '```',
      ].join('\n')))
    })
    const { providers, settings } = await setupProviders(join(dir, 'state'), port)
    const outcome = await runIsolatedDiffReview({
      stateDir: join(dir, 'state'),
      providers,
      getSettings: () => settings,
      taskPrompt: '在 sandbox.ts 新增只读守卫并在 workers.ts 主入口生效',
      workDir: repo,
      codeChangedPaths: ['src/runtime/sandbox.ts'],
      changedPaths: ['src/runtime/sandbox.ts'],
      changedCodeLines: 1,
    })
    expect(outcome.status).toBe('ok')
    const thirdReqText = JSON.stringify(requests[2]?.messages ?? [])
    expect(thirdReqText).not.toContain('sk-test-topsecret1234567890')
    expect(thirdReqText).toContain('硬红线')
    expect(thirdReqText).toContain('runWorker')

    const verdict = evaluateDiffReview({
      workflowRiskTier: classifyDiffRiskTier({ codeChangedPaths: ['src/runtime/sandbox.ts'], changedCodeLines: 1 }),
      codeChangedPaths: ['src/runtime/sandbox.ts'],
      changedPaths: ['src/runtime/sandbox.ts'],
      review: outcome,
    })
    expect(verdict.kind).toBe('deny')
    if (verdict.kind === 'deny') {
      expect(verdict.blockers[0]).toContain('src/runtime/sandbox.ts:2')
    }
  })

  it('三态诚实：非 JSON 乱码 → parse-failed → unmeasured；超时 → timeout → unmeasured；上游 500 → unavailable → unmeasured', async () => {
    const dir = mkTmp('iv-three-state-')
    const repo = await initSandboxRepo(dir)
    const { port } = await startMockOpenAi((body, _req, res) => {
      const promptText = JSON.stringify(body.messages ?? [])
      if (promptText.includes('CASE_GARBLED')) {
        sendSse(res, textSse(body.model ?? 'mock-verifier', '这是一段完全不包含 JSON 的自然语言胡言乱语'))
        return
      }
      if (promptText.includes('CASE_TIMEOUT')) {
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        // 保持连接挂起以触发超时硬保护
        return
      }
      if (promptText.includes('CASE_HTTP_500')) {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'upstream exploded' } }))
        return
      }
      if (promptText.includes('CASE_MAX_TOKENS')) {
        sendSse(res, textSse(body.model ?? 'mock-verifier', '{"verdict":"approve","findings":[]}', { prompt: 300, completion: 100 }))
        return
      }
      sendSse(res, toolSse(body.model ?? 'mock-verifier', `loop-${Date.now()}`, 'ls', { path: '.' }))
    })
    const { providers, settings } = await setupProviders(join(dir, 'state'), port)
    const baseReq = {
      stateDir: join(dir, 'state'),
      providers,
      getSettings: () => settings,
      workDir: repo,
      codeChangedPaths: ['src/runtime/sandbox.ts'] as const,
      changedPaths: ['src/runtime/sandbox.ts'] as const,
      changedCodeLines: 1,
    }

    const garbled = await runIsolatedDiffReview({ ...baseReq, taskPrompt: 'CASE_GARBLED' })
    expect(garbled.status).toBe('parse-failed')
    const garbledVerdict = evaluateDiffReview({
      workflowRiskTier: 'elevated', codeChangedPaths: baseReq.codeChangedPaths, review: garbled,
    })
    expect(garbledVerdict.kind).toBe('unmeasured')
    if (garbledVerdict.kind === 'unmeasured') expect(garbledVerdict.cause).toBe('parse-failed')

    const timedOut = await runIsolatedDiffReview({ ...baseReq, taskPrompt: 'CASE_TIMEOUT', timeoutMs: 180 })
    expect(timedOut.status).toBe('timeout')
    const timeoutVerdict = evaluateDiffReview({
      workflowRiskTier: 'elevated', codeChangedPaths: baseReq.codeChangedPaths, review: timedOut,
    })
    expect(timeoutVerdict.kind).toBe('unmeasured')
    if (timeoutVerdict.kind === 'unmeasured') expect(timeoutVerdict.cause).toBe('timeout')

    const httpErr = await runIsolatedDiffReview({ ...baseReq, taskPrompt: 'CASE_HTTP_500' })
    expect(httpErr.status).toBe('unavailable')
    const errVerdict = evaluateDiffReview({
      workflowRiskTier: 'elevated', codeChangedPaths: baseReq.codeChangedPaths, review: httpErr,
    })
    expect(errVerdict.kind).toBe('unmeasured')

    const overTokens = await runIsolatedDiffReview({ ...baseReq, taskPrompt: 'CASE_MAX_TOKENS', maxTokens: 50 })
    expect(overTokens.status).toBe('timeout')

    const overTurns = await runIsolatedDiffReview({ ...baseReq, taskPrompt: 'CASE_MAX_TURNS', maxTurns: 2 })
    expect(overTurns.status).toBe('timeout')

    const ctrl = new AbortController()
    setTimeout(() => ctrl.abort(), 60)
    const cancelled = await runIsolatedDiffReview({ ...baseReq, taskPrompt: 'CASE_TIMEOUT', timeoutMs: 5000, signal: ctrl.signal })
    expect(cancelled.status).toBe('unavailable')
  })

  it('buildDepositExtension 接活 verify.diff-review：fast 零调用、observe 仅记 wouldBlock、active 最多 2 轮拦截后升级不再重复调审阅器', async () => {
    const repo = await initSandboxRepo(mkTmp('diff-review-ext-'))
    await execFileAsync('git', ['checkout', 'HEAD', '--', 'src/runtime/sandbox.ts'], { cwd: repo })
    rmSync(join(repo, '.env'), { force: true })
    const pkg = await loadDepositPackage(join(packageRoot(), 'deposits', 'verify-diff-review'))

    const mount = (stage: 'observe' | 'active', runDiffReview: Parameters<typeof buildDepositExtension>[3]['runDiffReview']) => {
      const metrics: ModuleInvocationMetric[] = []
      const handlers = new Map<string, (ev: unknown) => Promise<unknown>>()
      const ext = buildDepositExtension(
        { id: 'verify.diff-review', name: 'verify.diff-review', kind: 'deposit', stage, path: '', hooks: ['agent_before_settle'], hasCases: true },
        pkg, m => metrics.push(m), { taskId: 'tk-dr', workDir: repo, taskPrompt: '修守卫', runDiffReview },
      )!
      const fn = typeof ext === 'function' ? ext : ext.factory
      fn({ on: (name: string, cb: (ev: unknown) => Promise<unknown>) => { handlers.set(name, cb) } } as never)
      return { metrics, settle: () => handlers.get('agent_before_settle')!({}) }
    }

    // 1) fast 改动（单普通小文件 <30 行）零调用直接 allow
    writeFileSync(join(repo, 'src', 'runtime', 'workers.ts'), 'export function runWorker() { return "ok2" }\n', 'utf8')
    let calls = 0
    const fastRun = mount('active', async () => { calls += 1; return { status: 'ok', verdict: 'approve', findings: [] } })
    expect(await fastRun.settle()).toBeUndefined()
    expect(calls).toBe(0)
    expect(fastRun.metrics[0]?.outcome).toBe('allow')

    // 2) 还原单文件后新增未跟踪 >30 行源码文件，应计入 changedCodeLines 并升档 elevated；observe 记 wouldBlock 不阻断
    await execFileAsync('git', ['checkout', 'HEAD', '--', 'src/runtime/workers.ts'], { cwd: repo })
    writeFileSync(join(repo, 'src', 'new-feature.ts'), Array.from({ length: 35 }, (_, i) => `export const v${i} = ${i}`).join('\n'), 'utf8')
    const rejectReviewer = async () => {
      calls += 1
      return {
        status: 'ok' as const, verdict: 'request_changes' as const,
        findings: [{ severity: 'high' as const, file: 'src/new-feature.ts', line: 1, issue: '未接入主入口', evidence: '主路由未调用' }],
      }
    }
    const obsRun = mount('observe', rejectReviewer)
    expect(await obsRun.settle()).toBeUndefined()
    expect(calls).toBe(1)
    expect(obsRun.metrics[0]).toMatchObject({ outcome: 'deny', wouldBlock: true })

    // 3) active 模式：第 1、2 轮返回 continue:true 退回返工；第 3 轮触发 rejectedRounds>=2 升级不再调 reviewer
    calls = 0
    const actRun = mount('active', rejectReviewer)
    const r1 = await actRun.settle() as { continue?: boolean }
    const r2 = await actRun.settle() as { continue?: boolean }
    const r3 = await actRun.settle()
    expect(r1?.continue).toBe(true)
    expect(r2?.continue).toBe(true)
    expect(r3).toBeUndefined()
    expect(calls).toBe(2)
    expect(actRun.metrics.map(m => m.outcome)).toEqual(['deny', 'deny', 'deny'])
    expect(actRun.metrics[2]?.reason).toContain('连续 2 轮')
  })
})
