/** Phase A 后端打磨红绿集成验收：14 套内置沉淀包审计与实跑、对话沉淀 Guard、会话跨重启续接、记忆治理、Worktree GC、预算熔断、RSI 提案与守护进程。 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { getDaemonStatus, readDaemonLogs, startDaemon, stopDaemon } from '../src/cli-daemon.ts'
import { createBackendApp } from '../src/server/app.ts'
import { createTraceRecorderExtension } from '../src/trace/recorder.ts'
import { provisionWorktree } from '../src/workspaces/index.ts'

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

function initTempGitRepo(dir: string): void {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'README.md'), '# demo\n', 'utf8')
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'demo', version: '1.0.0' }, null, 2), 'utf8')
  mkdirSync(join(dir, 'src'), { recursive: true })
  writeFileSync(join(dir, 'src', 'calc.mjs'), 'export const add = (a, b) => a - b\n', 'utf8')
  writeFileSync(join(dir, 'calc.test.mjs'), "import assert from 'node:assert/strict'\nimport test from 'node:test'\nimport { add } from './src/calc.mjs'\ntest('add', () => assert.equal(add(1, 2), 3))\n", 'utf8')
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' })
}

type MockReq = { model?: string; messages?: Array<{ role?: string; content?: unknown }> }

function startMockLlm(onRequest: (body: MockReq) => { text?: string; tool?: { id: string; name: string; args: unknown }; tokens?: number }): Promise<{ port: number }> {
  return new Promise(resolveSrv => {
    const srv = createServer((req, res) => {
      let raw = ''
      req.on('data', c => { raw += c })
      req.on('end', () => {
        const body = JSON.parse(raw || '{}') as MockReq
        const out = onRequest(body)
        const tok = out.tokens ?? 30
        const chunks = out.tool
          ? [
              { id: 'c1', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: out.tool.id, type: 'function', function: { name: out.tool.name, arguments: JSON.stringify(out.tool.args) } }] }, finish_reason: null }] },
              { id: 'c2', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: tok, completion_tokens: 10, total_tokens: tok + 10 } },
            ]
          : [
              { id: 't1', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta: { role: 'assistant', content: out.text ?? 'ok' }, finish_reason: null }] },
              { id: 't2', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: tok, completion_tokens: 10, total_tokens: tok + 10 } },
            ]
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`)
        res.write('data: [DONE]\n\n')
        res.end()
      })
    })
    servers.push(srv)
    srv.listen(0, '127.0.0.1', () => resolveSrv({ port: (srv.address() as { port: number }).port }))
  })
}

describe('Phase A 后端打磨验收', () => {
  it('自动挂载全部 14 套内置 deposits/ 并诚实区分可执行(6)与宿主作用域(8)，且真实执行拦阻与结单重试', async () => {
    const dir = mkTmp('v3-dep14-')
    const stateDir = join(dir, 'state')
    const workDir = join(dir, 'repo')
    initTempGitRepo(workDir)

    const { port } = await startMockLlm(body => {
      const msgs = body.messages ?? []
      const userAll = JSON.stringify(msgs.filter(m => m.role === 'user'))
      const toolResults = msgs.filter(m => m.role === 'tool').length
      const hasRetryNotice = userAll.includes('拦截结单')

      if (userAll.includes('CASE_OBSERVE_SWALLOW')) {
        if (toolResults === 0) return { tool: { id: 'tc-obs-sw', name: 'bash', args: { command: 'node --test || true' } } }
        return { text: 'obs done' }
      }
      if (userAll.includes('CASE_SECRET_AND_SWALLOW')) {
        if (toolResults === 0) return { tool: { id: 'tc-env', name: 'write', args: { path: '.env.local', content: 'A=1\n' } } }
        if (toolResults === 1) return { tool: { id: 'tc-swallow', name: 'bash', args: { command: 'node --test || true' } } }
        return { text: 'done' }
      }
      if (userAll.includes('CASE_GUARD_CUSTOM')) {
        if (toolResults === 0) return { tool: { id: 'tc-pkg', name: 'write', args: { path: 'package.json', content: '{}' } } }
        if (toolResults === 1) return { tool: { id: 'tc-ok', name: 'write', args: { path: 'src/calc.mjs', content: 'export const add = (a, b) => a + b\n' } } }
        if (hasRetryNotice && toolResults === 2) return { tool: { id: 'tc-test', name: 'bash', args: { command: 'node --test' } } }
        return { text: hasRetryNotice ? '已补跑测试并完成' : '未跑测试先汇报' }
      }
      return { text: 'ok' }
    })

    const app = await createBackendApp({ stateDir })
    await app.start(0)
    const base = app.server.baseUrl()
    const api = async (method: string, p: string, body?: unknown) => {
      const r = await fetch(`${base}${p}`, {
        method, headers: body !== undefined ? { 'content-type': 'application/json' } : {},
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      })
      return { status: r.status, body: await r.json() as Record<string, unknown> }
    }

    try {
      const mods = (await api('GET', '/api/modules')).body['items'] as Array<{ id: string; builtin?: boolean; runtimeCapability?: string; stage: string; error?: string }>
      const builtins = mods.filter(m => m.builtin)
      expect(builtins).toHaveLength(14)
      expect(builtins.every(m => !m.error)).toBe(true)
      expect(builtins.every(m => m.stage === 'observe')).toBe(true)
      const execIds = builtins.filter(m => m.runtimeCapability === 'executable').map(m => m.id).sort()
      expect(execIds).toEqual([
        'verify.change-test-coverage',
        'verify.changed-paths',
        'verify.command-contract',
        'verify.diff-review',
        'verify.rerun',
        'verify.secret-path-guard',
      ])
      expect(builtins.filter(m => m.runtimeCapability === 'host_scope_only')).toHaveLength(8)

      await api('PUT', '/api/providers/m', { name: 'M', api: 'openai-completions', baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'sk-m', models: [{ id: 'm1', name: 'm1' }] })
      await api('PATCH', '/api/settings', { approvalMode: 'full-trust', models: { codingWorker: { provider: 'm', model: 'm1' } } })

      // observe 态只记 wouldBlock 不阻断
      const tObs = await app.host.tasks.start({ mode: 'coding', title: 'obs', prompt: 'CASE_OBSERVE_SWALLOW', cwd: workDir, editMode: 'in-place' })
      await app.host.tasks.waitFor(tObs.id)
      const propRes = await api('GET', '/api/eval/proposals?minSeen=1')
      expect(propRes.status).toBe(200)
      const proposals = propRes.body['proposals'] as Array<{ kind: string; autoInstall: boolean; moduleId?: string }>
      expect(proposals.some(p => p.kind === 'promote_module' && p.moduleId === 'verify.command-contract' && p.autoInstall === false)).toBe(true)

      // 升级 verify.secret-path-guard 与 verify.command-contract 为 active，确定性前置拦截 .env.local 与 || true（零审批打扰）
      expect((await api('POST', '/api/modules/verify.secret-path-guard/stage', { stage: 'active' })).status).toBe(200)
      expect((await api('POST', '/api/modules/verify.command-contract/stage', { stage: 'active' })).status).toBe(200)
      const tAct = await app.host.tasks.start({ mode: 'coding', title: 'act', prompt: 'CASE_SECRET_AND_SWALLOW', cwd: workDir, editMode: 'in-place' })
      await app.host.tasks.waitFor(tAct.id)
      expect(app.host.rulings.list().filter(r => r.taskId === tAct.id)).toHaveLength(0)
      const trAct = (await api('GET', `/api/tasks/${tAct.id}/trace`)).body['events'] as Array<{ type: string; data: Record<string, unknown> }>
      expect(trAct.some(e => e.type === 'trace/trace_tool_blocked' && e.data['callId'] === 'tc-env')).toBe(true)
      expect(trAct.some(e => e.type === 'trace/trace_tool_blocked' && e.data['callId'] === 'tc-swallow')).toBe(true)

      // 沉淀自定义声明式 Guard（禁改 package.json + 必跑 node --test），经红绿+变异自测后热生效
      const g1 = await api('POST', '/api/modules/guard', {
        id: 'no-pkg-touch', name: '禁改清单', intent: '禁止修改 package.json', stage: 'active',
        ruleType: 'path_rules', forbiddenGlobs: ['package.json'],
      })
      expect(g1.status).toBe(200)
      expect(g1.body['ok']).toBe(true)
      expect((g1.body['selfTest'] as { mutationPassed: boolean }).mutationPassed).toBe(true)

      const g2 = await api('POST', '/api/modules/guard', {
        id: 'must-node-test', name: '必跑 node test', intent: '改代码结单前必须跑 node --test', stage: 'active',
        ruleType: 'command_check', requiredCommands: ['node --test'],
      })
      expect(g2.status).toBe(200)
      expect(g2.body['ok']).toBe(true)

      // 非法 Guard 必须拒绝
      const gBad = await api('POST', '/api/modules/guard', { id: 'bad', intent: '缺参数', ruleType: 'path_rules' })
      expect(gBad.status).toBe(400)

      // 实跑自定义 Guard：拦截 package.json、放行 src/calc.mjs、未跑 node --test 拦截结单并迫使单次重试跑通！
      const tCus = await app.host.tasks.start({ mode: 'coding', title: 'custom-guard', prompt: 'CASE_GUARD_CUSTOM', cwd: workDir, editMode: 'in-place' })
      const doneCus = await app.host.tasks.waitFor(tCus.id)
      expect(doneCus?.status).toBe('completed')
      expect(doneCus?.delivery?.summary).toContain('已补跑测试')
      const trCus = (await api('GET', `/api/tasks/${tCus.id}/trace`)).body['events'] as Array<{ type: string; data: Record<string, unknown> }>
      expect(trCus.some(e => e.type === 'trace/trace_tool_blocked' && e.data['callId'] === 'tc-pkg')).toBe(true)
      expect(trCus.some(e => e.type === 'trace/trace_tool_blocked' && e.data['callId'] === 'tc-ok')).toBe(false)
    } finally {
      await app.close()
    }
  }, 25_000)

  it('秘书会话跨重启自动续接 + POST /api/chat/reset 显式开新会话 + 记忆治理 API + 预算熔断', async () => {
    const dir = mkTmp('v3-resume-mem-')
    const stateDir = join(dir, 'state')
    const workDir = join(dir, 'work')
    mkdirSync(workDir, { recursive: true })
    const seenHistoryLengths: number[] = []
    let sawCodeword = false

    const { port } = await startMockLlm(body => {
      const msgs = body.messages ?? []
      const userMsgs = msgs.filter(m => m.role === 'user')
      const lastUser = JSON.stringify(userMsgs.at(-1) ?? '')
      if (lastUser.includes('BUDGET_BURN')) {
        const toolCount = msgs.filter(m => m.role === 'tool').length
        if (toolCount < 3) return { tool: { id: `b-${toolCount}`, name: 'ls', args: { path: '.' } }, tokens: 2000 }
        return { text: 'finished', tokens: 2000 }
      }
      seenHistoryLengths.push(userMsgs.length)
      if (lastUser.includes('回忆代号')) {
        sawCodeword = JSON.stringify(msgs).includes('代号青鸾')
        return { text: sawCodeword ? '记得：代号青鸾' : '不记得' }
      }
      return { text: '收到' }
    })

    // 进程 1：发第 1 轮消息 + 写长期记忆
    const app1 = await createBackendApp({ stateDir, includeBuiltinDeposits: false })
    await app1.start(0)
    const api1 = async (method: string, p: string, body?: unknown) => {
      const r = await fetch(`${app1.server.baseUrl()}${p}`, {
        method, headers: body !== undefined ? { 'content-type': 'application/json' } : {},
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      })
      return { status: r.status, body: await r.json() as Record<string, unknown> }
    }
    await api1('PUT', '/api/providers/m', { name: 'M', api: 'openai-completions', baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'sk-m', models: [{ id: 'm1', name: 'm1' }] })
    await api1('PATCH', '/api/settings', { models: { secretary: { provider: 'm', model: 'm1' }, fastWorker: { provider: 'm', model: 'm1' } } })
    const c1 = await api1('POST', '/api/chat', { text: '记住今天测试口令是代号青鸾' })
    expect(c1.status).toBe(200)
    const sid1 = c1.body['sessionId'] as string
    await app1.close()

    // 进程 2：重启同 stateDir，验证自动续接同一 Pi session 且历史上下文不失忆
    const app2 = await createBackendApp({ stateDir, includeBuiltinDeposits: false })
    await app2.start(0)
    const api2 = async (method: string, p: string, body?: unknown) => {
      const r = await fetch(`${app2.server.baseUrl()}${p}`, {
        method, headers: body !== undefined ? { 'content-type': 'application/json' } : {},
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      })
      return { status: r.status, body: await r.json() as Record<string, unknown> }
    }
    try {
      const c2 = await api2('POST', '/api/chat', { text: '请回忆代号' })
      expect(c2.status).toBe(200)
      expect(c2.body['sessionId']).toBe(sid1)
      expect(sawCodeword).toBe(true)

      // 显式 reset 后开启全新会话，旧上下文不再带入
      const rst = await api2('POST', '/api/chat/reset')
      expect(rst.status).toBe(200)
      const c3 = await api2('POST', '/api/chat', { text: '请回忆代号' })
      expect(c3.status).toBe(200)
      expect(c3.body['sessionId']).not.toBe(sid1)
      expect(sawCodeword).toBe(false)

      // 记忆治理 API：写入 -> 查询 -> 撤销 tombstone -> 手动 dream
      const ref = app2.host.appender.append({
        id: 'ev-mem-1', at: new Date().toISOString(), stream: 'memory:m2', type: 'trigger.received',
        source: { kind: 'human', ref: 'boss' }, evidence: [], taint: 'trusted', payload: {},
      })
      const written = await app2.host.memory.propose({
        layer: 'm2', scope: 'global', sourceType: 'user_direct', sourceRef: ref, author: 'user',
        statement: '汇报禁用废话', verbatimQuote: '汇报禁用废话', evidenceText: '老板原话：汇报禁用废话', resident: true,
      })
      expect(written.kind).toBe('accepted')
      const entryId = written.kind === 'accepted' ? written.entry.id : ''
      const list1 = (await api2('GET', '/api/memory')).body['entries'] as Array<{ id: string }>
      expect(list1.some(e => e.id === entryId)).toBe(true)
      expect((await api2('POST', '/api/memory/tombstone', { entryId, reason: '测试撤销' })).status).toBe(200)
      const list2 = (await api2('GET', '/api/memory')).body['entries'] as Array<{ id: string }>
      expect(list2.some(e => e.id === entryId)).toBe(false)
      const listAll = (await api2('GET', '/api/memory?includeInvalidated=true')).body['entries'] as Array<{ id: string; invalidatedBy?: string }>
      expect(listAll.find(e => e.id === entryId)?.invalidatedBy).toBeTruthy()
      const dreamRes = await api2('POST', '/api/memory/dream', { force: true })
      expect(dreamRes.status).toBe(200)
      expect(dreamRes.body['ok']).toBe(true)

      // Token 预算硬熔断
      const tBudget = await app2.host.tasks.start({ mode: 'readonly', title: 'budget', prompt: 'BUDGET_BURN', cwd: workDir, maxTokens: 500 })
      const doneBudget = await app2.host.tasks.waitFor(tBudget.id)
      expect(doneBudget?.status).toBe('failed')
      expect(doneBudget?.error).toContain('超过预算上限')
    } finally {
      await app2.close()
    }
  }, 20_000)

  it('工作区增强（discover / init-git 安全红线 / 受治理 Worktree GC / BYOK presets）与后台守护 CLI 闭环', async () => {
    const dir = mkTmp('v3-ws-daemon-')
    const stateDir = join(dir, 'state')
    const scanRoot = join(dir, 'projects')
    const repoA = join(scanRoot, 'repo-a')
    const plainDir = join(scanRoot, 'plain-app')
    initTempGitRepo(repoA)
    mkdirSync(join(scanRoot, 'node_modules', 'fake-git', '.git'), { recursive: true })
    mkdirSync(plainDir, { recursive: true })
    writeFileSync(join(plainDir, 'index.js'), 'console.log(1)\n', 'utf8')

    const app = await createBackendApp({ stateDir, includeBuiltinDeposits: false })
    await app.start(0)
    const api = async (method: string, p: string, body?: unknown) => {
      const r = await fetch(`${app.server.baseUrl()}${p}`, {
        method, headers: body !== undefined ? { 'content-type': 'application/json' } : {},
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      })
      return { status: r.status, body: await r.json() as Record<string, unknown> }
    }

    try {
      // BYOK presets
      const presets = (await api('GET', '/api/providers/presets')).body['items'] as Array<{ id: string }>
      expect(presets.some(p => p.id === 'deepseek')).toBe(true)

      // discover 跳过 node_modules
      const disc = await api('POST', '/api/workspaces/discover', { path: scanRoot, maxDepth: 3 })
      expect(disc.status).toBe(200)
      const discItems = disc.body['items'] as Array<{ path: string }>
      expect(discItems.map(i => i.path)).toEqual([repoA])

      // init-git 拒绝 homedir，允许普通子目录并可选初始提交
      expect((await api('POST', '/api/workspaces/init-git', { path: homedir() })).status).toBe(403)
      const inited = await api('POST', '/api/workspaces/init-git', { path: plainDir, initialCommit: true })
      expect(inited.status).toBe(200)
      expect((inited.body['probe'] as { isGitRepo: boolean; hasCommits: boolean; suggestedEditMode: string }).suggestedEditMode).toBe('worktree')

      // 注册工作区并测试受治理 Worktree GC：未合并脏树必须保留，已合并干净树安全回收
      await api('PUT', '/api/workspaces', { workspaces: [{ id: 'repo-a', repository: repoA, baseBranch: 'main', editMode: 'worktree' }] })
      const ws = app.host.getSettings().workspaces[0]!
      const wtMerged = join(stateDir, 'worktrees', 'tk-merged')
      const wtDirty = join(stateDir, 'worktrees', 'tk-dirty')
      await provisionWorktree({ ticketId: 'tk-merged', workspace: ws, executionName: 'tk-merged', targetDir: wtMerged, appender: app.host.appender })
      await provisionWorktree({ ticketId: 'tk-dirty', workspace: ws, executionName: 'tk-dirty', targetDir: wtDirty, appender: app.host.appender })
      writeFileSync(join(wtDirty, 'dirty.txt'), 'uncommitted\n', 'utf8')

      const gc = await api('POST', '/api/workspaces/gc')
      expect(gc.status).toBe(200)
      expect(gc.body['checked']).toBe(2)
      expect(gc.body['removed']).toBe(1)
      expect(gc.body['kept']).toBe(1)
      expect(existsSync(wtMerged)).toBe(false)
      expect(existsSync(wtDirty)).toBe(true)
    } finally {
      await app.close()
    }

    // 真实后台守护进程测试（基于已编译的 lib/cli.js + 随机端口 + 隔离 stateDir）
    const cliJs = resolve('lib/cli.js')
    if (existsSync(cliJs)) {
      const dState = join(dir, 'daemon-state')
      const started = await startDaemon({ cliScript: cliJs, stateDir: dState, port: 0 })
      expect(started.ok).toBe(true)
      expect(started.meta.port).toBeGreaterThan(0)
      const st = await getDaemonStatus(dState)
      expect(st.running).toBe(true)
      const logs = readDaemonLogs(dState, 10)
      expect(logs).toContain('dsh-secretary v3 已启动')
      const stopped = await stopDaemon(dState)
      expect(stopped.ok).toBe(true)
      expect((await getDaemonStatus(dState)).running).toBe(false)
    }
  }, 25_000)

  it('轨迹审计修复回归：模块检视/删除、maxChangedFiles 自测、deposit 配对回放、command-contract 零误拦、编码读越界/沙箱逃逸拦截、连续报错熔断与关闭防崩溃', async () => {
    const dir = mkTmp('v3-trace-fixes-')
    const stateDir = join(dir, 'state')
    const workDir = join(dir, 'repo')
    initTempGitRepo(workDir)

    let errorLoopCount = 0
    const { port } = await startMockLlm(body => {
      const msgs = body.messages ?? []
      const userAll = JSON.stringify(msgs.filter(m => m.role === 'user'))
      const toolResults = msgs.filter(m => m.role === 'tool').length

      if (userAll.includes('CASE_SAFE_LS_OR')) {
        if (toolResults === 0) return { tool: { id: 'c-ls', name: 'bash', args: { command: 'ls nonexistent_dir 2>/dev/null || echo "no dir"' } } }
        if (toolResults === 1) return { tool: { id: 'c-esc', name: 'read', args: { path: '/etc/hosts' } } }
        if (toolResults === 2) return { tool: { id: 'c-okw', name: 'write', args: { path: join(workDir, 'src/ok.mjs'), content: 'export const x = 1\n' } } }
        return { text: 'safe done' }
      }
      if (userAll.includes('CASE_DEFECT_PKG')) {
        if (toolResults === 0) return { tool: { id: 'c-pkg', name: 'write', args: { path: 'package.json', content: '{}' } } }
        return { text: 'tried pkg' }
      }
      if (userAll.includes('CASE_ERROR_LOOP')) {
        errorLoopCount += 1
        return { tool: { id: `loop-${errorLoopCount}`, name: 'read', args: { path: '/etc/hosts' } } }
      }
      return { text: 'ok' }
    })

    const app = await createBackendApp({ stateDir })
    await app.start(0)
    const api = async (method: string, p: string, body?: unknown) => {
      const r = await fetch(`${app.server.baseUrl()}${p}`, {
        method, headers: body !== undefined ? { 'content-type': 'application/json' } : {},
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      })
      return { status: r.status, body: await r.json() as Record<string, unknown> }
    }

    try {
      await api('PUT', '/api/providers/m', { name: 'M', api: 'openai-completions', baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'sk-m', models: [{ id: 'm1', name: 'm1' }] })
      await api('PATCH', '/api/settings', { approvalMode: 'full-trust', models: { codingWorker: { provider: 'm', model: 'm1' } } })

      // 1) maxChangedFiles=3 即使传 6 个 mustAllowSamples 也应通过红绿+变异自测，且可通过 GET /api/modules/:id 检视配置
      const gRes = await api('POST', '/api/modules/guard', {
        id: 'limit-and-lock', name: '禁锁限3', intent: '禁改 package.json 且仅限 src/ 内最多改 3 个文件', stage: 'active',
        ruleType: 'path_rules', forbiddenGlobs: ['package.json'], allowedPrefixes: ['src/'], maxChangedFiles: 3,
        mustAllowSamples: ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts', 'src/e.ts', 'src/f.ts'],
      })
      expect(gRes.status).toBe(200)
      expect(gRes.body['ok']).toBe(true)
      const insp = await api('GET', '/api/modules/verify.limit-and-lock')
      expect(insp.status).toBe(200)
      expect((insp.body['rule'] as { maxChangedFiles: number }).maxChangedFiles).toBe(3)

      // 内置包禁止删除
      expect((await api('DELETE', '/api/modules/verify.command-contract')).status).toBe(400)

      // 2) verify.command-contract 升级 active 后：普通 ls || echo 零误拦；编码 Worker 读 /etc/hosts 被越界拦截且轨迹含非空 reason + systemPromptChars
      expect((await api('POST', '/api/modules/verify.command-contract/stage', { stage: 'active' })).status).toBe(200)
      const tSafe = await app.host.tasks.start({ mode: 'coding', title: 'safe-ls', prompt: 'CASE_SAFE_LS_OR', cwd: workDir, editMode: 'in-place' })
      await app.host.tasks.waitFor(tSafe.id)
      const trSafe = (await api('GET', `/api/tasks/${tSafe.id}/trace`)).body['events'] as Array<{ type: string; data: Record<string, unknown> }>
      expect(trSafe.some(e => e.type === 'trace/trace_tool_blocked' && e.data['callId'] === 'c-ls')).toBe(false)
      const escBlocked = trSafe.find(e => e.type === 'trace/trace_tool_blocked' && e.data['callId'] === 'c-esc')
      expect(escBlocked).toBeTruthy()
      expect(String(escBlocked?.data['reason'] ?? '')).toContain('禁止访问工作区外路径')
      expect(trSafe.some(e => e.type === 'trace/trace_provider_req' && Number(e.data['systemPromptChars']) > 100)).toBe(true)

      // 3) 采集真实轨迹并对 kind='deposit' Guard 运行配对回放（不再报 400）
      const tDef = await app.host.tasks.start({ mode: 'coding', title: 'def-pkg', prompt: 'CASE_DEFECT_PKG', cwd: workDir, editMode: 'in-place' })
      await app.host.tasks.waitFor(tDef.id)
      const capClean = await api('POST', '/api/eval/capture', { taskId: tSafe.id, caseId: 'dep-clean', expected: 'clean' })
      expect(capClean.status).toBe(200)
      expect(capClean.body['cwd']).toBeTruthy()
      expect((await api('POST', '/api/eval/capture', { taskId: tDef.id, caseId: 'dep-defect', expected: 'defect' })).status).toBe(200)
      const rep = await api('POST', '/api/eval/replay', { moduleId: 'verify.limit-and-lock' })
      expect(rep.status).toBe(200)
      expect(rep.body['catchGain']).toBe(1)
      expect(rep.body['falseBlockDelta']).toBe(0)
      expect(rep.body['verdict']).toBe('promote_candidate')
      const repCmd = await api('POST', '/api/eval/replay', { moduleId: 'verify.command-contract' })
      expect(repCmd.status).toBe(200)
      expect(repCmd.body['falseBlockDelta']).toBe(0)

      // 3b) OpenAI Responses API 发包摘要（payload.input + developer role）必须提取 messageCount 与 systemPromptChars
      const capturedReq: Record<string, unknown>[] = []
      const ext = createTraceRecorderExtension({ onEvent: e => { if (e.kind === 'provider_req') capturedReq.push(e.payload) } })
      let reqHandler: ((ev: { payload: unknown }, ctx: { sessionManager: { getSessionId(): string } }) => void) | undefined
      const extFactory = typeof ext === 'function' ? ext : ext.factory
      extFactory({
        on: (ev: string, fn: unknown) => { if (ev === 'before_provider_request') reqHandler = fn as typeof reqHandler },
        appendEntry: () => {},
      } as never)
      reqHandler?.({ payload: { model: 'deepseek-v4.1-flash', input: [{ role: 'developer', content: 'You are a strict coding worker.' }, { role: 'user', content: 'hi' }], tools: [{ name: 'read' }] } }, { sessionManager: { getSessionId: () => 's-resp' } })
      expect(capturedReq[0]?.['messageCount']).toBe(2)
      expect(Number(capturedReq[0]?.['systemPromptChars'])).toBeGreaterThan(20)

      // 4) 连续 5 次工具报错自动熔断（不再死循环 93 轮）
      const tLoop = await app.host.tasks.start({ mode: 'coding', title: 'err-loop', prompt: 'CASE_ERROR_LOOP', cwd: workDir, editMode: 'in-place' })
      const doneLoop = await app.host.tasks.waitFor(tLoop.id)
      expect(doneLoop?.status).toBe('failed')
      expect(doneLoop?.error).toContain('连续')
      expect(errorLoopCount).toBeLessThanOrEqual(6)

      // 5) 删除自建 Guard 成功
      expect((await api('DELETE', '/api/modules/verify.limit-and-lock')).status).toBe(200)
      expect((await api('GET', '/api/modules/verify.limit-and-lock')).status).toBe(404)
    } finally {
      await app.close()
    }
  }, 25_000)
})
