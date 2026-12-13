/** Stage 7 Wave 2A 集成验收：Web 搜索、Guard 飞轮、误拦回流、自校准、SOP 草案、记忆指标与 git revert、Patrol 调度及工具接线。 */
import { execFileSync } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { detectHallucinatedDispatch, promptSessionStreaming } from '../src/runtime/briefing-prompts.ts'
import { RuntimeEventBus } from '../src/runtime/event-bus.ts'
import { SAFE_READ_TOOLS } from '../src/runtime/sandbox.ts'
import { SecretaryHost } from '../src/runtime/secretary-host.ts'
import { buildSecretaryTools } from '../src/runtime/secretary-tools.ts'
import { buildWebTools } from '../src/runtime/web-tools.ts'
import { createBackendApp, type BackendApp } from '../src/server/app.ts'

const temps: string[] = []
const servers: Server[] = []
const apps: BackendApp[] = []
const hosts: SecretaryHost[] = []

afterEach(async () => {
  while (apps.length) await apps.pop()!.close()
  while (hosts.length) await hosts.pop()!.close()
  while (servers.length) {
    const s = servers.pop()!
    s.closeAllConnections?.()
    await new Promise<void>(r => s.close(() => r()))
  }
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true })
})

function mkTmp(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  temps.push(dir)
  return dir
}

function initGitRepo(dir: string): void {
  mkdirSync(join(dir, 'src'), { recursive: true })
  writeFileSync(join(dir, 'src', 'index.ts'), 'export const v = 1\n', 'utf8')
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir })
  execFileSync('git', ['config', 'user.email', 'test@local'], { cwd: dir })
  execFileSync('git', ['config', 'user.name', 'Tester'], { cwd: dir })
  execFileSync('git', ['add', '-A'], { cwd: dir })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir })
}

async function reqJson(baseUrl: string, method: string, path: string, body?: unknown) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    ...(body !== undefined ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
  })
  return { status: res.status, body: (await res.json()) as Record<string, unknown> }
}

async function bootApp(prefix: string, repoDir?: string) {
  const stateDir = mkTmp(prefix)
  const app = await createBackendApp({
    stateDir,
    ...(repoDir ? { initialSettings: { workspaces: [{ id: 'demo', repository: repoDir, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'worktree' }] } } : {}),
  })
  apps.push(app)
  await app.start(0)
  return { app, stateDir, baseUrl: app.server.baseUrl() }
}

describe('Stage 7 Wave 2A: Backend Host & HTTP Routes', () => {
  it('1. Web Search 配置读写脱敏、key 保留、非法 provider 400 与 /test 路由', async () => {
    const { baseUrl } = await bootApp('s7-ws-')

    const initGet = await reqJson(baseUrl, 'GET', '/api/web-search')
    expect(initGet.status).toBe(200)
    expect(initGet.body).toEqual({ enabled: true, provider: 'auto', keyConfigured: false })

    const bad = await reqJson(baseUrl, 'PUT', '/api/web-search', { provider: 'nonexistent-engine' })
    expect(bad.status).toBe(400)

    const badSearx = await reqJson(baseUrl, 'PUT', '/api/web-search', { provider: 'searxng', baseUrl: '' })
    expect(badSearx.status).toBe(400)
    expect((await reqJson(baseUrl, 'GET', '/api/web-search')).body['provider']).toBe('auto')

    const putKey = await reqJson(baseUrl, 'PUT', '/api/web-search', {
      enabled: true, provider: 'tavily', apiKey: 'tvly-secret-1234567890',
    })
    expect(putKey.status).toBe(200)
    expect(putKey.body).toEqual({ enabled: true, provider: 'tavily', keyConfigured: true, keyMasked: 'tvly***7890' })
    expect(JSON.stringify(putKey.body)).not.toContain('tvly-secret-1234567890')

    const keepKey = await reqJson(baseUrl, 'PUT', '/api/web-search', { enabled: false })
    expect(keepKey.status).toBe(200)
    expect(keepKey.body['enabled']).toBe(false)
    expect(keepKey.body['keyConfigured']).toBe(true)
    expect(keepKey.body['keyMasked']).toBe('tvly***7890')

    const testDisabled = await reqJson(baseUrl, 'POST', '/api/web-search/test', { query: '南京天气' })
    expect(testDisabled.status).toBe(200)
    expect(testDisabled.body['ok']).toBe(false)
    expect(testDisabled.body['provider']).toBe('tavily')
    expect(testDisabled.body['count']).toBe(0)
    expect(testDisabled.body['error']).toBe('disabled')

    const cleared = await reqJson(baseUrl, 'PUT', '/api/web-search', { clearApiKey: true, provider: 'auto' })
    expect(cleared.status).toBe(200)
    expect(cleared.body['keyConfigured']).toBe(false)
  })

  it('2. Guard 飞轮草案（RSI 提案 + Diff 批注）可直接过 POST /api/modules/guard 四门准入', async () => {
    const repoDir = mkTmp('s7-flywheel-repo-')
    initGitRepo(repoDir)
    const { app, baseUrl } = await bootApp('s7-flywheel-', repoDir)

    const rsiDraft = await reqJson(baseUrl, 'POST', '/api/eval/proposals/draft-guard', {
      key: 'path:outside-scope',
      rootKind: 'path_violation',
      category: 'scope',
      sharedLoci: ['secrets/prod.env'],
      summary: '禁止修改生产凭据文件',
    })
    expect(rsiDraft.status).toBe(200)
    const draft1 = rsiDraft.body['draft'] as Record<string, unknown>
    expect(draft1['stage']).toBe('observe')

    const create1 = await reqJson(baseUrl, 'POST', '/api/modules/guard', draft1)
    expect(create1.status).toBe(200)
    expect(create1.body['ok']).toBe(true)

    const missTask = await reqJson(baseUrl, 'POST', '/api/tasks/tk-missing/comments/c-1/draft-guard')
    expect(missTask.status).toBe(404)

    app.host.tasks.upsert({
      id: 'tk-cmt-1', mode: 'coding', title: '修复鉴权校验', prompt: '修一下',
      workDir: repoDir, editMode: 'worktree', workspaceId: 'demo', status: 'completed',
      createdAt: '2026-12-09T10:00:00.000Z',
      comments: [{ id: 'cmt-1', path: 'src/auth.ts', line: 12, comment: '只能改 src/auth/ 目录下文件', at: '2026-12-09T10:01:00.000Z' }],
    })
    const missComment = await reqJson(baseUrl, 'POST', '/api/tasks/tk-cmt-1/comments/nope/draft-guard')
    expect(missComment.status).toBe(404)

    const cmtDraft = await reqJson(baseUrl, 'POST', '/api/tasks/tk-cmt-1/comments/cmt-1/draft-guard')
    expect(cmtDraft.status).toBe(200)
    const draft2 = cmtDraft.body['draft'] as Record<string, unknown>
    expect(draft2['stage']).toBe('observe')

    const create2 = await reqJson(baseUrl, 'POST', '/api/modules/guard', draft2)
    expect(create2.status).toBe(200)
    expect(create2.body['ok']).toBe(true)
  })

  it('3. falseBlock 误拦转发与 POST /api/eval/modules/:id/reject 回流账本 bossRejectCount', async () => {
    const { app, baseUrl } = await bootApp('s7-reject-')

    app.host.appender.append({
      id: 'mod:inv:demo-1', at: '2026-12-09T10:00:00.000Z', stream: 'ticket:tk-fb-1', type: 'module.invoked',
      source: { kind: 'system', ref: 'test' }, evidence: [], taint: 'trusted',
      payload: { moduleId: 'guard.demo-block', taskId: 'tk-fb-1', outcome: 'deny', stage: 'enforce', durationMs: 12 },
    })

    const waitApproval = app.host.rulings.requestApproval({
      question: '是否允许写入 src/a.ts？', taskId: 'tk-fb-1', toolName: 'edit', callId: 'call-fb-1', rawScore: 0.72,
    })
    const pending = app.host.rulings.list({ status: 'pending' })
    expect(pending).toHaveLength(1)

    const resolveRes = await reqJson(baseUrl, 'POST', `/api/rulings/${pending[0]!.id}`, {
      decision: 'approve', note: '这是一次误拦', falseBlock: true,
    })
    expect(resolveRes.status).toBe(200)
    expect(resolveRes.body['falseBlock']).toBe(true)
    await waitApproval

    const rejRes = await reqJson(baseUrl, 'POST', '/api/eval/modules/guard.demo-block/reject', {
      taskId: 'tk-fb-1', reason: '老板手动标记误拦',
    })
    expect(rejRes.status).toBe(200)
    expect(rejRes.body['ok']).toBe(true)
    expect(rejRes.body['moduleId']).toBe('guard.demo-block')

    const ledger = await reqJson(baseUrl, 'GET', '/api/eval/ledger')
    expect(ledger.status).toBe(200)
    const row = (ledger.body['items'] as Array<{ moduleId: string; bossRejectCount: number }>).find(i => i.moduleId === 'guard.demo-block')
    expect(row?.bossRejectCount).toBe(2)
  })

  it('4. 审批自校准 GET/POST /api/eval/calibration 与 /fit（unmeasured -> seed 标签 -> measured 持久化）', async () => {
    const { app, baseUrl } = await bootApp('s7-cal-')

    const initCal = await reqJson(baseUrl, 'GET', '/api/eval/calibration')
    expect(initCal.status).toBe(200)
    expect(initCal.body['currentScaler']).toBeNull()
    expect(initCal.body['readyToFit']).toBe(false)

    const unmeasFit = await reqJson(baseUrl, 'POST', '/api/eval/calibration/fit', {})
    expect(unmeasFit.status).toBe(200)
    expect(unmeasFit.body['ok']).toBe(false)
    expect(unmeasFit.body['state']).toBe('unmeasured')

    const pairs: Array<[number, 'approve' | 'reject']> = [
      [0.12, 'approve'], [0.21, 'approve'], [0.34, 'approve'],
      [0.72, 'reject'], [0.85, 'reject'], [0.91, 'reject'],
    ]
    pairs.forEach(([rawScore, decision], idx) => {
      const callId = `cal-call-${idx}`
      app.host.appender.append({
        id: `ps-${idx}`, at: `2026-12-09T10:0${idx}:00.000Z`, stream: 'ticket:tk-cal', type: 'gate.calibrated_pre_screen',
        source: { kind: 'system', ref: 'oracle' }, evidence: [], taint: 'trusted',
        payload: { gateId: 'approval.smart-auto', callId, ticketId: 'tk-cal', toolName: 'bash', rawScore, calibratedProb: rawScore, decision: 'ask' },
      })
      app.host.appender.append({
        id: `rl-${idx}`, at: `2026-12-09T10:0${idx}:05.000Z`, stream: 'ticket:tk-cal', type: 'ruling.decided',
        source: { kind: 'human', ref: 'boss' }, evidence: [], taint: 'trusted',
        payload: { rulingId: `rl-${idx}`, kind: 'tool_approval', decision, callId, ticketId: 'tk-cal', toolName: 'bash' },
      })
    })

    const readyCal = await reqJson(baseUrl, 'GET', '/api/eval/calibration')
    expect(readyCal.status).toBe(200)
    expect(readyCal.body['labeledCount']).toBe(6)
    expect(readyCal.body['readyToFit']).toBe(true)

    const fitRes = await reqJson(baseUrl, 'POST', '/api/eval/calibration/fit', {})
    expect(fitRes.status).toBe(200)
    expect(fitRes.body['ok']).toBe(true)
    expect(fitRes.body['state']).toBe('measured')
    expect((fitRes.body['scaler'] as { fitted?: boolean }).fitted).toBe(true)

    const afterCal = await reqJson(baseUrl, 'GET', '/api/eval/calibration')
    expect((afterCal.body['currentScaler'] as { fitted?: boolean } | null)?.fitted).toBe(true)
  })

  it('5. SOP 草案、记忆可信指标、Git 历史与安全 git revert（允许 m1–m6，400 拦截 m0）', async () => {
    const { app, baseUrl } = await bootApp('s7-mem-')

    const sopRes = await reqJson(baseUrl, 'GET', '/api/eval/sop-drafts?minSupport=2')
    expect(sopRes.status).toBe(200)
    expect(Array.isArray(sopRes.body['drafts'])).toBe(true)

    const metricsRes = await reqJson(baseUrl, 'GET', '/api/memory/metrics')
    expect(metricsRes.status).toBe(200)
    expect(typeof metricsRes.body['repeatQuestionRate']).toBe('number')

    const ref = app.host.appender.append({
      id: 'mem-seed-1', at: '2026-12-09T10:00:00.000Z', stream: 'memory:m2', type: 'trigger.received',
      source: { kind: 'human', ref: 'boss' }, evidence: [], taint: 'trusted', payload: { text: '测试回滚记忆' },
    })
    await app.host.memory.propose({
      layer: 'm2', scope: 'global', sourceType: 'user_direct', sourceRef: ref, author: 'user',
      statement: '回答保持简短直接', verbatimQuote: '测试回滚记忆', evidenceText: '测试回滚记忆', topicKey: 'concise-style',
    })
    await app.host.flusher.flush()

    const hist = await reqJson(baseUrl, 'GET', '/api/memory/history?limit=20')
    expect(hist.status).toBe(200)
    const commits = hist.body['items'] as Array<{ hash: string; files: string[]; revertable: boolean }>
    const m2Commit = commits.find(c => c.revertable && c.files.some(f => f.startsWith('m2/')))
    const m0Commit = commits.find(c => !c.revertable && c.files.some(f => f.startsWith('m0/')))
    expect(m2Commit).toBeTruthy()
    expect(m0Commit).toBeTruthy()

    const blockM0 = await reqJson(baseUrl, 'POST', '/api/memory/revert', { commitHash: m0Commit!.hash })
    expect(blockM0.status).toBe(400)

    const revertOk = await reqJson(baseUrl, 'POST', '/api/memory/revert', { commitHash: m2Commit!.hash, reason: '撤销测试写入' })
    expect(revertOk.status).toBe(200)
    expect(revertOk.body['ok']).toBe(true)
    expect(revertOk.body['revertedHash']).toBe(m2Commit!.hash)
  })

  it('6. Patrol 零 Token 巡检路由：状态、手动触发、红线 403、建删自定义任务与暂停总闸', async () => {
    const repoDir = mkTmp('s7-patrol-repo-')
    initGitRepo(repoDir)
    const { app, baseUrl } = await bootApp('s7-patrol-', repoDir)

    const st = await reqJson(baseUrl, 'GET', '/api/patrol')
    expect(st.status).toBe(200)
    expect(st.body['running']).toBe(true)
    expect(st.body['paused']).toBe(false)
    expect((st.body['jobs'] as Array<{ jobId: string }>).map(j => j.jobId)).toEqual([
      'stale-ticket-patrol', 'dreamer-scheduled', 'worktree-gc',
    ])

    const runRes = await reqJson(baseUrl, 'POST', '/api/patrol/run', { force: true })
    expect(runRes.status).toBe(200)
    expect(runRes.body['paused']).toBe(false)
    expect((runRes.body['ran'] as unknown[]).length).toBeGreaterThanOrEqual(3)

    const redlineJob = await reqJson(baseUrl, 'POST', '/api/patrol/jobs', {
      name: '危险命令', workspaceId: 'demo', precheckCommand: 'rm -rf /tmp/x',
    })
    expect(redlineJob.status).toBe(403)

    const addJob = await reqJson(baseUrl, 'POST', '/api/patrol/jobs', {
      id: 'git-status-check', name: '检查仓库状态', workspaceId: 'demo', precheckCommand: 'git status --short',
    })
    expect(addJob.status).toBe(200)
    expect((addJob.body['job'] as { id: string }).id).toBe('git-status-check')

    const delOk = await reqJson(baseUrl, 'DELETE', '/api/patrol/jobs/git-status-check')
    expect(delOk.status).toBe(200)
    expect(delOk.body['removed']).toBe(true)

    const delMissing = await reqJson(baseUrl, 'DELETE', '/api/patrol/jobs/git-status-check')
    expect(delMissing.status).toBe(404)

    app.host.updateSettings({ paused: true })
    const pausedRun = await reqJson(baseUrl, 'POST', '/api/patrol/run', { force: true })
    expect(pausedRun.status).toBe(200)
    expect(pausedRun.body).toEqual({ paused: true, ran: [] })

    // B4c: CSRF Origin & simple-request Content-Type checks
    const badOrigin = await fetch(`${baseUrl}/api/patrol/run`, { method: 'POST', headers: { origin: 'https://evil.example', 'content-type': 'application/json' }, body: '{}' })
    expect(badOrigin.status).toBe(403)
    const nullOrigin = await fetch(`${baseUrl}/api/patrol`, { headers: { origin: 'null' } })
    expect(nullOrigin.status).toBe(403)
    const goodOrigin = await fetch(`${baseUrl}/api/patrol`, { headers: { origin: 'http://localhost:5173' } })
    expect(goodOrigin.status).toBe(200)
    for (const ct of ['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=x']) {
      const badCt = await fetch(`${baseUrl}/api/patrol/run`, { method: 'POST', headers: { 'content-type': ct }, body: '{}' })
      expect(badCt.status).toBe(415)
    }
  })

  it('7. run_task 含 declaredPaths、buildWebTools/SAFE_READ_TOOLS 接线与编码完成触发 Dreamer', async () => {
    expect(SAFE_READ_TOOLS.has('web_search')).toBe(true)
    expect(SAFE_READ_TOOLS.has('web_fetch')).toBe(true)
    expect(detectHallucinatedDispatch('已派发联网查询，taskId 见上', new Set(['web_search']))).toBe(false)

    const webTools = buildWebTools()
    expect(webTools.map(t => t.name).sort()).toEqual(['web_fetch', 'web_search'])

    let dreamReqCount = 0
    const seenWorkerTools = new Set<string>()
    const llmSrv = createServer((req, res) => {
      let raw = ''
      req.on('data', c => { raw += c })
      req.on('end', () => {
        const body = JSON.parse(raw || '{}') as { model?: string; tools?: Array<{ function?: { name?: string }; name?: string }>; messages?: Array<{ role?: string; content?: unknown }> }
        for (const t of body.tools ?? []) {
          const n = t.function?.name ?? t.name
          if (n) seenWorkerTools.add(n)
        }
        const sys = String(body.messages?.find(m => m.role === 'system')?.content ?? '')
        if (sys.includes('记忆') || body.model === 'mock-dream') {
          dreamReqCount += 1
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ id: 'd1', object: 'chat.completion', created: 1, model: 'mock-dream', choices: [{ index: 0, message: { role: 'assistant', content: '[]' }, finish_reason: 'stop' }] }))
          return
        }
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        const replyText = `已完成编码任务\n${'实现细节与测试验证记录。'.repeat(360)}`
        res.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta: { role: 'assistant', content: replyText }, finish_reason: null }] })}\n\n`)
        res.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`)
        res.write('data: [DONE]\n\n')
        res.end()
      })
    })
    servers.push(llmSrv)
    await new Promise<void>(r => llmSrv.listen(0, '127.0.0.1', () => r()))
    const port = (llmSrv.address() as { port: number }).port

    const stateDir = mkTmp('s7-host-wire-')
    const repoDir = mkTmp('s7-host-repo-')
    initGitRepo(repoDir)
    const host = await SecretaryHost.create({ stateDir })
    hosts.push(host)

    const tools = buildSecretaryTools({
      memoryDir: host.memoryDir, tasks: host.tasks, rulings: host.rulings, workItems: host.workItems,
      memory: host.memory, ftsIndex: host.ftsIndex, transcriptFts: host.transcriptFts, epochInjector: host.epochInjector,
      appender: host.appender, now: () => new Date(), getSessionFile: () => undefined, getLastBossText: () => '', appendFeed: e => host.appendFeed(e),
    })
    const runReadonlyTool = tools.find(t => t.name === 'run_readonly')!
    const runTaskTool = tools.find(t => t.name === 'run_task')!
    expect(runReadonlyTool.description).toContain('默认必须留空')
    expect(runReadonlyTool.description).toContain('严禁擅自填写')
    expect(runTaskTool.description).toContain('默认必须留空')
    expect(runTaskTool.description).toContain('严禁擅自填写')
    const props = (runTaskTool.parameters as unknown as { properties: Record<string, unknown> }).properties
    expect('declaredPaths' in props).toBe(true)

    host.providers.upsertProvider({
      id: 'local', name: 'Local', baseUrl: `http://127.0.0.1:${port}/v1`, api: 'openai-completions', apiKey: 'sk-test',
      models: [{ id: 'mock-coder', name: 'Coder' }, { id: 'mock-dream', name: 'Dream' }],
    })
    host.updateSettings({
      models: { codingWorker: { provider: 'local', model: 'mock-coder' }, dreamer: { provider: 'local', model: 'mock-dream' } },
      workspaces: [{ id: 'demo', repository: repoDir, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'worktree' }],
    })

    const rec = await host.tasks.start({
      mode: 'coding', title: '触发做梦编码任务', prompt: '直接完成', workspaceId: 'demo', declaredPaths: ['src/index.ts'],
    })
    const done = await host.tasks.waitFor(rec.id)
    expect(done?.status).toBe('completed')
    expect(done?.declaredPaths).toEqual(['src/index.ts'])
    expect(done?.sessionId).toBeTruthy()
    expect(seenWorkerTools.has('web_search')).toBe(true)
    expect(seenWorkerTools.has('web_fetch')).toBe(true)

    for (let i = 0; i < 40; i++) {
      if (dreamReqCount > 0 && host.dreamer.status().lastReport?.trigger === 'ticket_end') break
      await new Promise(r => setTimeout(r, 50))
    }
    expect(dreamReqCount).toBeGreaterThan(0)
    expect(host.dreamer.status().lastReport?.trigger).toBe('ticket_end')
  })

  it('8. BUG-5: tool_execution_end 在 details.ok===false 时标 isError=true 并剥离 UNTRUSTED_WEB_DATA 定界符', async () => {
    const bus = new RuntimeEventBus()
    const toolEnds: Array<{ isError?: boolean; summary?: string }> = []
    bus.subscribe(ev => {
      if (ev.type === 'chat.tool' && (ev.data as { phase?: string }).phase === 'end') {
        toolEnds.push(ev.data as { isError?: boolean; summary?: string })
      }
    })
    let listener: ((ev: unknown) => void) | undefined
    const fakeSession = {
      subscribe: (fn: (ev: unknown) => void) => { listener = fn; return () => { listener = undefined } },
      prompt: async () => {
        listener?.({ type: 'message_start', message: { role: 'assistant' } })
        listener?.({
          type: 'tool_execution_end',
          toolCallId: 'wf-1',
          toolName: 'web_fetch',
          isError: false,
          result: {
            content: [{ type: 'text', text: '[UNTRUSTED_WEB_DATA nonce=deadbeef12345678]\nweb_fetch failed: URL not allowed\n[/UNTRUSTED_WEB_DATA nonce=deadbeef12345678]' }],
            details: { ok: false, error: 'URL not allowed' },
          },
        })
        listener?.({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [] } })
      },
    } as never
    await promptSessionStreaming(fakeSession, 'fetch', bus, 'att-w', 'boss', () => false)
    expect(toolEnds).toHaveLength(1)
    expect(toolEnds[0]?.isError).toBe(true)
    expect(toolEnds[0]?.summary).toBe('web_fetch failed: URL not allowed')
    expect(toolEnds[0]?.summary).not.toContain('UNTRUSTED_WEB_DATA')
  })
})
