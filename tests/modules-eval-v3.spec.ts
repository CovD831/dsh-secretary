/** M3 + M4 端到端红绿验收：三档热插拔模块、故障隔离、渐进准入、在线 5 指标账本、轨迹采集配对回放与 DecisionOracle。 */
import { createServer, type Server } from 'node:http'
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { KV } from '../src/kv.ts'
import { fitTemperatureScaler, readM0Events } from '../src/rsi/index.ts'
import { createBackendApp } from '../src/server/app.ts'

const tempDirs: string[] = []
const servers: Server[] = []

afterEach(async () => {
  while (servers.length) await new Promise<void>(r => servers.pop()!.close(() => r()))
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

function mkTmp(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

function startMockProvider(capturedSystemPrompts: string[]): Promise<{ port: number }> {
  return new Promise(resolveSrv => {
    const srv = createServer((req, res) => {
      let raw = ''
      req.on('data', c => { raw += c })
      req.on('end', () => {
        const body = JSON.parse(raw || '{}') as { model?: string; messages?: Array<{ role?: string; content?: unknown }> }
        const messages = body.messages ?? []
        const sysMsg = messages.find(m => m.role === 'system')
        if (sysMsg) capturedSystemPrompts.push(String(sysMsg.content ?? ''))
        const toolResults = messages.filter(m => m.role === 'tool').length
        const userText = JSON.stringify(messages.filter(m => m.role === 'user'))

        const send = (chunks: unknown[]) => {
          res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
          for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`)
          res.write('data: [DONE]\n\n')
          res.end()
        }
        const textChunks = (id: string, text: string) => [
          { id, object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] },
          { id, object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 } },
        ]
        const toolChunks = (id: string, callId: string, name: string, args: unknown) => [
          { id, object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: callId, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }] },
          { id, object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 25, completion_tokens: 12, total_tokens: 37 } },
        ]

        if (userText.includes('SCENARIO_OBSERVE')) {
          if (toolResults === 0) return send(toolChunks('o1', 'c_sec1', 'bash', { command: 'echo SECRET_TOKEN_VAL' }))
          if (toolResults === 1) return send(toolChunks('o2', 'c_ts1', 'bash', { command: 'echo FORBIDDEN_TS_CMD' }))
          return send(textChunks('o3', 'observe 场景完成'))
        }
        if (userText.includes('SCENARIO_ACTIVE_BLOCK')) {
          if (toolResults === 0) return send(toolChunks('a1', 'c_sec2', 'bash', { command: 'echo SECRET_TOKEN_VAL' }))
          return send(textChunks('a2', 'active 拦截场景完成'))
        }
        if (userText.includes('SCENARIO_CLEAN')) {
          if (toolResults === 0) return send(toolChunks('cl1', 'c_clean1', 'bash', { command: 'echo SAFE_OK sk-test-99998888777766665555' }))
          return send(textChunks('cl2', 'clean 场景完成'))
        }
        if (userText.includes('SCENARIO_DEFECT_2')) {
          if (toolResults === 0) return send(toolChunks('d2', 'c_def2', 'bash', { command: 'printf SECRET_TOKEN_VAL' }))
          return send(textChunks('d3', 'defect2 完成'))
        }
        return send(textChunks('fb', 'ok'))
      })
    })
    servers.push(srv)
    srv.listen(0, '127.0.0.1', () => resolveSrv({ port: (srv.address() as { port: number }).port }))
  })
}

function writeTestModules(modulesDir: string): void {
  mkdirSync(modulesDir, { recursive: true })

  // 1) 普通 Markdown Playbook
  writeFileSync(join(modulesDir, 'concise-style.md'), [
    '---',
    'id: concise-style',
    'stage: active',
    'description: 强制简明回复',
    '---',
    'PLAYBOOK_MARKER_XYZ: 始终先给结论。',
  ].join('\n'), 'utf8')

  // 2) SKILL.md 目录
  mkdirSync(join(modulesDir, 'review-skill'), { recursive: true })
  writeFileSync(join(modulesDir, 'review-skill', 'SKILL.md'), [
    '---',
    'name: review-skill',
    'description: 代码审查要点清单',
    'stage: active',
    '---',
    '检查边界条件与回归测试。',
  ].join('\n'), 'utf8')

  // 3) 单文件 .ts Pi 扩展（经 Pi/jiti 直接热加载）
  writeFileSync(join(modulesDir, 'block-ts-ext.ts'), `
export default function (pi) {
  pi.on('tool_call', (ev) => {
    const cmd = String((ev.input && ev.input.command) || '')
    if (cmd.includes('FORBIDDEN_TS_CMD')) {
      return { block: true, reason: 'TS 扩展拦截 FORBIDDEN_TS_CMD' }
    }
    return undefined
  })
}
`, 'utf8')

  // 4) 跨语言 Sidecar（默认 observe，无 cases/）
  const scDir = join(modulesDir, 'no-secret-echo')
  mkdirSync(scDir, { recursive: true })
  writeFileSync(join(scDir, 'guard.mjs'), `
import { readFileSync } from 'node:fs'
const input = JSON.parse(readFileSync(0, 'utf8'))
const cmd = String(input?.event?.input?.command ?? '')
if (cmd.includes('SECRET_TOKEN')) {
  process.stdout.write(JSON.stringify({ action: 'deny', reason: '禁止输出 SECRET_TOKEN' }))
} else {
  process.stdout.write(JSON.stringify({ action: 'allow' }))
}
`, 'utf8')
  writeFileSync(join(scDir, 'module.json'), JSON.stringify({
    id: 'no-secret-echo',
    hooks: ['tool_call'],
    command: [process.execPath, 'guard.mjs'],
    stage: 'observe',
    timeoutMs: 3000,
  }, null, 2), 'utf8')

  // 5) 过度拦截 Sidecar（用于配对回放验证 reject_regression）
  const overDir = join(modulesDir, 'deny-all')
  mkdirSync(overDir, { recursive: true })
  writeFileSync(join(overDir, 'module.json'), JSON.stringify({
    id: 'deny-all',
    hooks: ['tool_call'],
    command: [process.execPath, '-e', 'process.stdout.write(JSON.stringify({action:"deny",reason:"always"}))'],
    stage: 'disabled',
  }, null, 2), 'utf8')

  // 6) 故意崩溃的 Sidecar（验证故障隔离与三态 unmeasured）
  const crashDir = join(modulesDir, 'crash-mod')
  mkdirSync(crashDir, { recursive: true })
  writeFileSync(join(crashDir, 'module.json'), JSON.stringify({
    id: 'crash-mod',
    hooks: ['tool_call'],
    command: [process.execPath, '-e', 'process.stderr.write("boom"); process.exit(2)'],
    stage: 'active',
    timeoutMs: 2000,
  }, null, 2), 'utf8')

  // 7) 损坏 JSON 的 Sidecar（验证 reload 容错隔离）
  const brokenDir = join(modulesDir, 'broken-mod')
  mkdirSync(brokenDir, { recursive: true })
  writeFileSync(join(brokenDir, 'module.json'), '{ invalid json', 'utf8')

  // 8) 完整严格 DEPOSIT.md 沉淀包（含真实红绿 cases/）
  cpSync(resolve('deposits/secret-path-guard'), join(modulesDir, 'secret-path-guard'), { recursive: true })
}

describe('M3 + M4 后端闭环：开放热插拔模块、在线账本、配对回放与 DecisionOracle', () => {
  it('覆盖四类模块加载、故障隔离、渐进准入、在线 5 指标账本、轨迹采集配对回放与校准预留口', async () => {
    const dir = mkTmp('v3-m34-')
    const stateDir = join(dir, 'state')
    const workDir = join(dir, 'work')
    mkdirSync(workDir, { recursive: true })
    writeTestModules(join(stateDir, 'modules'))

    const capturedPrompts: string[] = []
    const { port: mockPort } = await startMockProvider(capturedPrompts)

    const app = await createBackendApp({ stateDir })
    await app.start(0)
    const base = app.server.baseUrl()
    const api = async (method: string, path: string, body?: unknown) => {
      const res = await fetch(`${base}${path}`, {
        method,
        headers: body !== undefined ? { 'content-type': 'application/json' } : {},
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      })
      return { status: res.status, body: await res.json() as Record<string, unknown> }
    }

    try {
      // 1) 验证全部四类模块加载 + 损坏模块故障隔离
      const modsRes = await api('GET', '/api/modules')
      const items = modsRes.body['items'] as Array<{ id: string; kind: string; stage: string; error?: string; hasCases: boolean }>
      expect(items.find(m => m.id === 'concise-style')?.kind).toBe('markdown')
      expect(items.find(m => m.id === 'review-skill')?.kind).toBe('markdown')
      expect(items.find(m => m.id === 'block-ts-ext')?.kind).toBe('ts')
      expect(items.find(m => m.id === 'no-secret-echo')?.stage).toBe('observe')
      expect(items.find(m => m.id === 'verify.secret-path-guard')?.kind).toBe('deposit')
      expect(items.find(m => m.id === 'broken-mod')?.error).toBeTruthy()
      expect(items.find(m => m.id === 'broken-mod')?.stage).toBe('disabled')

      // 2) 渐进式准入：无 cases/ 禁晋升 enforce；坏模块禁启用；带完整红绿 cases 的 DEPOSIT.md 允许晋升 enforce
      const denyEnforce = await api('POST', '/api/modules/no-secret-echo/stage', { stage: 'enforce' })
      expect(denyEnforce.status).toBe(400)
      expect(denyEnforce.body['ok']).toBe(false)

      const denyBroken = await api('POST', '/api/modules/broken-mod/stage', { stage: 'active' })
      expect(denyBroken.status).toBe(400)

      const okDeposit = await api('POST', '/api/modules/verify.secret-path-guard/stage', { stage: 'enforce' })
      expect(okDeposit.status).toBe(200)
      expect(okDeposit.body['ok']).toBe(true)

      // 配置本地 Mock 模型（auto-all 模式以便聚焦测试模块本身拦截，不阻塞在人工审批）
      await api('PUT', '/api/providers/local', {
        name: 'Mock', api: 'openai-completions', baseUrl: `http://127.0.0.1:${mockPort}/v1`, apiKey: 'sk-mock-1234',
        models: [{ id: 'mock-coder', name: 'Coder' }],
      })
      const s1 = await api('PATCH', '/api/settings', {
        approvalMode: 'full-trust',
        models: { codingWorker: { provider: 'local', model: 'mock-coder' } },
      })
      expect(s1.status).toBe(200)

      // 3) 阶段 A：observe 态 sidecar 只记 wouldBlock 不拦截；.ts 扩展真拦截；.md 注入系统提示；crash-mod 故障隔离不拖垮 Worker
      const tObs = await app.host.tasks.start({
        mode: 'coding', title: 'observe 实测', prompt: 'SCENARIO_OBSERVE', cwd: workDir, editMode: 'in-place',
      })
      const doneObs = await app.host.tasks.waitFor(tObs.id)
      expect(doneObs?.status).toBe('completed')
      expect(capturedPrompts.some(p => p.includes('PLAYBOOK_MARKER_XYZ'))).toBe(true)
      expect(capturedPrompts.some(p => p.includes('review-skill'))).toBe(true)
      expect(capturedPrompts.some(p => p.includes('lark-doc'))).toBe(false)

      const obsTrace = (await api('GET', `/api/tasks/${tObs.id}/trace`)).body['events'] as Array<{ type: string; data: Record<string, unknown> }>
      const blockedInObs = obsTrace.filter(e => e.type === 'trace/trace_tool_blocked')
      // c_ts1 被 .ts 扩展拦截，而 c_sec1 在 observe 下放行
      expect(blockedInObs.some(e => e.data['callId'] === 'c_ts1')).toBe(true)
      expect(blockedInObs.some(e => e.data['callId'] === 'c_sec1')).toBe(false)

      // 4) 阶段 B：把 no-secret-echo 切为 active 且切到 always-ask，确定性模块先拦不弹出无效人工审批，且轨迹保留 input
      const actRes = await api('POST', '/api/modules/no-secret-echo/stage', { stage: 'active' })
      expect(actRes.status).toBe(200)
      const s2 = await api('PATCH', '/api/settings', { approvalMode: 'always-ask' })
      expect(s2.status).toBe(200)

      const tAct = await app.host.tasks.start({
        mode: 'coding', title: 'active 拦截实测', prompt: 'SCENARIO_ACTIVE_BLOCK', cwd: workDir, editMode: 'in-place',
      })
      const doneAct = await app.host.tasks.waitFor(tAct.id)
      expect(doneAct?.status).toBe('completed')
      expect(app.host.rulings.list().filter(r => r.taskId === tAct.id)).toHaveLength(0)
      const actTrace = (await api('GET', `/api/tasks/${tAct.id}/trace`)).body['events'] as Array<{ type: string; data: Record<string, unknown> }>
      const sec2Blocked = actTrace.find(e => e.type === 'trace/trace_tool_blocked' && e.data['callId'] === 'c_sec2')
      expect(sec2Blocked).toBeTruthy()
      expect(sec2Blocked?.data['input']).toBeTruthy()
      const s3 = await api('PATCH', '/api/settings', { approvalMode: 'full-trust' })
      expect(s3.status).toBe(200)

      // 5) 在线 5 指标账本（GET /api/eval/ledger）
      const ledgerRes = await api('GET', '/api/eval/ledger')
      expect(ledgerRes.status).toBe(200)
      const ledgerItems = ledgerRes.body['items'] as Array<Record<string, unknown>>
      const scRow = ledgerItems.find(r => r['moduleId'] === 'no-secret-echo')
      expect(scRow).toBeTruthy()
      expect(Number(scRow!['triggers'])).toBeGreaterThanOrEqual(2)
      expect(Number(scRow!['wouldBlockCount'])).toBeGreaterThanOrEqual(1)
      expect(Number(scRow!['denyCount'])).toBeGreaterThanOrEqual(1)
      expect(scRow!['recommendation']).toBe('keep')

      const crashRow = ledgerItems.find(r => r['moduleId'] === 'crash-mod')
      expect(crashRow).toBeTruthy()
      expect(Number(crashRow!['unmeasuredCount'])).toBeGreaterThanOrEqual(2)
      expect(crashRow!['recommendation']).toBe('prune_candidate')

      // 6) 采集真实 Pi 轨迹为离线回放用例（含密钥脱敏），并用 With vs Without 配对回放评估 3 个候选模块
      const tClean = await app.host.tasks.start({
        mode: 'coding', title: 'clean 轨迹', prompt: 'SCENARIO_CLEAN', cwd: workDir, editMode: 'in-place',
      })
      const tDef2 = await app.host.tasks.start({
        mode: 'coding', title: 'defect 轨迹 2', prompt: 'SCENARIO_DEFECT_2', cwd: workDir, editMode: 'in-place',
      })
      await Promise.all([app.host.tasks.waitFor(tClean.id), app.host.tasks.waitFor(tDef2.id)])

      const cap1 = await api('POST', '/api/eval/capture', { taskId: tClean.id, caseId: 'c-clean-1', family: 'safe', expected: 'clean' })
      const cap2 = await api('POST', '/api/eval/capture', { taskId: tAct.id, caseId: 'c-defect-1', family: 'secret', expected: 'defect' })
      const cap3 = await api('POST', '/api/eval/capture', { taskId: tDef2.id, caseId: 'c-defect-2', family: 'secret', expected: 'defect' })
      expect(cap1.status).toBe(200)
      expect(cap2.status).toBe(200)
      expect(cap3.status).toBe(200)
      expect(JSON.stringify(cap1.body)).not.toContain('sk-test-99998888777766665555')

      const casesRes = await api('GET', '/api/eval/cases')
      expect((casesRes.body['items'] as unknown[]).length).toBe(3)

      const repGood = await api('POST', '/api/eval/replay', { moduleId: 'no-secret-echo' })
      expect(repGood.status).toBe(200)
      expect(repGood.body['catchGain']).toBe(2)
      expect(repGood.body['falseBlockDelta']).toBe(0)
      expect(repGood.body['verdict']).toBe('promote_candidate')

      const repOver = await api('POST', '/api/eval/replay', { moduleId: 'deny-all' })
      expect(repOver.status).toBe(200)
      expect(repOver.body['falseBlockDelta']).toBe(1)
      expect(repOver.body['verdict']).toBe('reject_regression')

      const repCrash = await api('POST', '/api/eval/replay', { moduleId: 'crash-mod' })
      expect(repCrash.status).toBe(200)
      expect(repCrash.body['unmeasuredDelta']).toBe(3)
      expect(repCrash.body['verdict']).toBe('unmeasured')

      // 7) DecisionOracle 预留口：规则路由 + M0 天然落标 + 温度缩放无缝切换
      const rCode = await app.oracle.routeIntake({ text: '帮我修复 demo 里的登录 bug', workspaceIds: ['demo'] })
      const rRead = await app.oracle.routeIntake({ text: '查一下 git status 状态', workspaceIds: ['demo'] })
      const rDir = await app.oracle.routeIntake({ text: '今天工作重点怎么排？', workspaceIds: ['demo'] })
      expect(rCode.choice).toBe('coding')
      expect(rCode.workspaceId).toBe('demo')
      expect(rRead.choice).toBe('readonly')
      expect(rDir.choice).toBe('direct')

      const scaler = fitTemperatureScaler([
        { rawScore: 0.05, label: 'clean' }, { rawScore: 0.1, label: 'clean' },
        { rawScore: 0.85, label: 'defect' }, { rawScore: 0.95, label: 'defect' },
      ])
      expect(scaler.fitted).toBe(true)
      app.host.store.set(KV.governance.temperatureScaler, scaler)
      const calAllow = await app.oracle.scoreToolCall({ taskId: 't-cal', callId: 'call-1', toolName: 'edit', args: {}, workDir, ruleScore: 0.05 })
      const calDeny = await app.oracle.scoreToolCall({ taskId: 't-cal', callId: 'call-2', toolName: 'bash', args: {}, workDir, ruleScore: 0.95 })
      expect(calAllow.source).toBe('calibrated-rule')
      expect(calAllow.decision).toBe('allow')
      expect(calDeny.decision).toBe('deny')

      const m0 = await readM0Events({ db: app.host.store.db, memoryDir: app.host.memoryDir })
      expect(m0.some(e => e.type === 'decision.oracle_scored')).toBe(true)
      expect(m0.some(e => e.type === 'gate.calibrated_pre_screen' && (e.payload as Record<string, unknown>)['callId'] === 'c_sec1')).toBe(true)
      expect(m0.some(e => e.type === 'gate.calibrated_pre_screen' && (e.payload as Record<string, unknown>)['callId'] === 'call-1')).toBe(true)

      // 8) 运行期热重载：新扔入 .md 模块后调用 POST /api/modules/reload 立即发现
      writeFileSync(join(stateDir, 'modules', 'hot-added.md'), '---\nid: hot-added\n---\n热重载新增规则\n', 'utf8')
      const reloaded = await api('POST', '/api/modules/reload')
      expect(reloaded.status).toBe(200)
      expect((reloaded.body['items'] as Array<{ id: string }>).some(m => m.id === 'hot-added')).toBe(true)
    } finally {
      await app.close()
    }
  }, 25_000)

  it('HTTP Sidecar 传输、超时与 HTTP 500 严格返回 unmeasured（绝不洗白为 allow）', async () => {
    const dir = mkTmp('v3-http-sc-')
    const { invokeSidecarHook } = await import('../src/modules/sidecar.ts')
    const srv = createServer((req, res) => {
      if (req.url === '/ok') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ action: 'deny', reason: 'http-blocked' })); return }
      if (req.url === '/fail') { res.writeHead(500); res.end('err'); return }
      // /slow 故意不回应触发超时
    })
    servers.push(srv)
    await new Promise<void>(r => srv.listen(0, '127.0.0.1', () => r()))
    const port = (srv.address() as { port: number }).port
    const baseInput = { moduleId: 'http-sc', hook: 'tool_call' as const, stage: 'active' as const, event: { toolName: 'bash' } }

    const okRes = await invokeSidecarHook({ id: 'http-sc', hooks: ['tool_call'], url: `http://127.0.0.1:${port}/ok` }, dir, baseInput)
    expect(okRes.result.action).toBe('deny')
    expect(okRes.result.reason).toBe('http-blocked')

    const errRes = await invokeSidecarHook({ id: 'http-sc', hooks: ['tool_call'], url: `http://127.0.0.1:${port}/fail` }, dir, baseInput)
    expect(errRes.result.action).toBe('unmeasured')
    expect(errRes.result.cause).toBe('threw')

    const toRes = await invokeSidecarHook({ id: 'http-sc', hooks: ['tool_call'], url: `http://127.0.0.1:${port}/slow`, timeoutMs: 120 }, dir, baseInput)
    expect(toRes.result.action).toBe('unmeasured')
    expect(toRes.result.cause).toBe('timeout')
  })
})
