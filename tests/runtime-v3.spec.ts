/** M2 后端端到端红绿验收：OS 沙箱真隔离、零执行秘书、双轨执行（Worktree/原地）、审批挂起唤醒、结单验证与 HTTP+SSE。 */
import { execFile } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import {
  classifyToolRisk, createSandboxedBashOperations, isHardRedline, isOsSandboxAvailable, SecretaryHost,
} from '../src/runtime/index.ts'
import { SecretaryHttpServer } from '../src/server/http-server.ts'

const execFileAsync = promisify(execFile)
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

async function initGitRepo(dir: string): Promise<string> {
  const repo = join(dir, 'repo')
  mkdirSync(repo, { recursive: true })
  writeFileSync(join(repo, 'app.txt'), 'version=1\n', 'utf8')
  await execFileAsync('git', ['init', '-b', 'main'], { cwd: repo })
  await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo })
  await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: repo })
  await execFileAsync('git', ['add', '.'], { cwd: repo })
  await execFileAsync('git', ['commit', '-m', 'init'], { cwd: repo })
  return repo
}

function startMockProviderServer(): Promise<{ port: number }> {
  return new Promise(resolve => {
    const srv = createServer((req, res) => {
      if (req.method === 'GET' && req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ data: [{ id: 'mock-sec' }, { id: 'mock-fast' }, { id: 'mock-coder' }] }))
        return
      }
      let raw = ''
      req.on('data', c => { raw += c })
      req.on('end', () => {
        const body = JSON.parse(raw || '{}') as { model?: string; max_tokens?: number; stream?: boolean; messages?: Array<{ role?: string; content?: unknown }> }
        if (body.stream === false || body.max_tokens === 1) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ id: 'probe-1', choices: [{ message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }] }))
          return
        }
        const messages = body.messages ?? []
        const last = messages.at(-1)
        const toolResults = messages.filter(m => m.role === 'tool').length
        const allText = JSON.stringify(messages)
        const send = (chunks: unknown[]) => {
          res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
          for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`)
          res.write('data: [DONE]\n\n')
          res.end()
        }
        const textChunks = (id: string, text: string) => [
          { id, object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta: { role: 'assistant', content: text.slice(0, 6) }, finish_reason: null }] },
          { id, object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta: { content: text.slice(6) }, finish_reason: null }] },
          { id, object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 30, completion_tokens: 12, total_tokens: 42 } },
        ]
        const toolChunks = (id: string, callId: string, name: string, args: unknown) => [
          { id, object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: callId, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }] },
          { id, object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 35, completion_tokens: 15, total_tokens: 50 } },
        ]

        if (body.model === 'mock-sec') {
          const lastUser = JSON.stringify(messages.filter(m => m.role === 'user').at(-1)?.content ?? '')
          if (lastUser.includes('后台任务已完成')) {
            return send(textChunks('s3', `简报：${lastUser.includes('version=1') ? 'app.txt 内容为 version=1' : '后台任务已完成'}`))
          }
          if (last?.role === 'tool') return send(textChunks('s2', `已派只读分析任务，稍后简报。`))
          return send(toolChunks('s1', 'c_ro', 'run_readonly', { title: '查看 app.txt', prompt: '读取 app.txt', workspace: 'demo' }))
        }
        if (body.model === 'mock-fast') {
          if (last?.role === 'tool') return send(textChunks('f2', `文件内容为 ${String(last.content).trim()}`))
          return send(toolChunks('f1', 'c_read', 'read', { path: 'app.txt' }))
        }
        if (body.model === 'mock-coder') {
          if (allText.includes('INPLACE_ONLY')) {
            if (toolResults === 0) return send(toolChunks('ip1', 'c_ip', 'edit', { path: 'app.txt', edits: [{ oldText: 'version=1', newText: 'version=inplace' }] }))
            return send(textChunks('ip2', '原地修改已完成'))
          }
          if (toolResults === 0) return send(toolChunks('w1', 'c_bad', 'bash', { command: 'rm -rf /tmp/blocked-by-boss' }))
          if (toolResults === 1) return send(toolChunks('w2', 'c_edit', 'edit', { path: 'app.txt', edits: [{ oldText: 'version=1', newText: 'version=2' }] }))
          if (!allText.includes('验证命令未通过')) return send(textChunks('w3', '准备初次结单'))
          if (toolResults === 2) return send(toolChunks('w4', 'c_fix', 'write', { path: 'verified.txt', content: 'ok\n' }))
          return send(textChunks('w5', '已补齐 verified.txt 并通过验证'))
        }
        return send(textChunks('fb', 'ok'))
      })
    })
    servers.push(srv)
    srv.listen(0, '127.0.0.1', () => resolve({ port: (srv.address() as { port: number }).port }))
  })
}

describe('M2 v3 后端核心：沙箱、双轨执行、审批上浮与 HTTP+SSE', () => {
  it('红绿校验硬红线与 macOS Seatbelt 沙箱写边界', async () => {
    const root = mkTmp('v3-sb-')
    const allowed = join(root, 'work')
    const outside = join(root, 'outside')
    mkdirSync(allowed, { recursive: true })
    mkdirSync(outside, { recursive: true })

    expect(isHardRedline('write', { path: '.env.local' }, allowed)).toBeTruthy()
    expect(isHardRedline('bash', { command: 'cat ~/.dsh/config.json' }, allowed)).toBeTruthy()
    expect(classifyToolRisk('write', { path: '../outside/pwn.txt' }, allowed).risk).toBe('ask')
    expect(classifyToolRisk('write', { path: 'src/ok.ts' }, allowed).risk).toBe('safe')

    if (isOsSandboxAvailable()) {
      const sb = createSandboxedBashOperations(allowed, { requireOsSandbox: true })
      expect(sb.mode).toBe('macos-seatbelt')
      let okOut = ''
      const okRes = await sb.operations.exec('echo INSIDE_OK > inside.txt && cat inside.txt', allowed, { onData: b => { okOut += b.toString('utf8') } })
      expect(okRes.exitCode).toBe(0)
      expect(okOut).toContain('INSIDE_OK')

      let denyOut = ''
      const denyRes = await sb.operations.exec(`echo ESCAPE > "${join(outside, 'escaped.txt')}"`, allowed, { onData: b => { denyOut += b.toString('utf8') } })
      expect(denyRes.exitCode).not.toBe(0)
      expect(existsSync(join(outside, 'escaped.txt'))).toBe(false)
    }
  })

  it('HTTP+SSE 全链路：BYOK 正交发现/探活、零执行秘书轻轨、Worktree+审批+结单验证重试、原地修改与无损轨迹', async () => {
    const dir = mkTmp('v3-e2e-')
    const repoDir = await initGitRepo(dir)
    const stateDir = join(dir, 'state')
    const { port: mockPort } = await startMockProviderServer()

    const host = await SecretaryHost.create({ stateDir })
    const server = new SecretaryHttpServer({ host })
    await server.start(0)
    const base = server.baseUrl()
    const api = async (method: string, path: string, body?: unknown) => {
      const res = await fetch(`${base}${path}`, {
        method,
        headers: body !== undefined ? { 'content-type': 'application/json' } : {},
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      })
      return { status: res.status, body: await res.json() as Record<string, unknown> }
    }

    try {
      // 1) BYOK 模型发现 vs 真实探活正交分离 + 密钥脱敏
      const modelsRes = await api('POST', '/api/providers/models', { baseUrl: `http://127.0.0.1:${mockPort}/v1`, apiKey: 'sk-test-1234569999' })
      expect(modelsRes.body['ok']).toBe(true)
      expect((modelsRes.body['models'] as unknown[]).length).toBe(3)

      const probeRes = await api('POST', '/api/providers/probe', { baseUrl: `http://127.0.0.1:${mockPort}/v1`, apiKey: 'sk-test-1234569999', model: 'mock-sec' })
      expect(probeRes.body['ok']).toBe(true)
      expect(typeof probeRes.body['latencyMs']).toBe('number')

      await api('PUT', '/api/providers/local', {
        name: 'Local Mock',
        api: 'openai-completions',
        baseUrl: `http://127.0.0.1:${mockPort}/v1`,
        apiKey: 'sk-test-1234569999',
        models: [{ id: 'mock-sec', name: 'Sec' }, { id: 'mock-fast', name: 'Fast' }, { id: 'mock-coder', name: 'Coder' }],
      })
      const listedProviders = await api('GET', '/api/providers')
      expect(JSON.stringify(listedProviders.body)).not.toContain('sk-test-1234569999')
      expect((listedProviders.body['items'] as Array<{ keyMasked?: string }>)[0]?.keyMasked).toBe('sk-t***9999')

      await api('PATCH', '/api/settings', {
        briefingMode: 'auto',
        models: {
          secretary: { provider: 'local', model: 'mock-sec' },
          fastWorker: { provider: 'local', model: 'mock-fast' },
          codingWorker: { provider: 'local', model: 'mock-coder' },
        },
        workspaces: [{ id: 'demo', repository: repoDir, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'worktree' }],
      })

      // 2) 零执行秘书主会话 + 非阻塞只读子代理（免 Worktree）+ 异步精炼简报（主时间线不铺 readonly 原始卡片）
      const chatRes = await api('POST', '/api/chat', { text: '帮我查一下 demo 仓库里的 app.txt' })
      expect(chatRes.status).toBe(200)
      expect(host.getSecretaryActiveTools().sort()).toEqual(['ask_boss', 'escalate_to_planner', 'memory_recall', 'memory_write', 'run_readonly', 'run_task', 'task_status', 'web_fetch', 'web_search'])
      const roTask = host.tasks.list().find(t => t.mode === 'readonly')
      expect(roTask?.editMode).toBe('readonly')
      expect(roTask?.workDir).toBe(repoDir)
      await host.tasks.waitFor(roTask!.id)
      let feedAfterRo: Array<{ kind: string; text: string; meta?: { briefing?: boolean; sourceTasks?: Array<{ id: string }> } }> = []
      for (let i = 0; i < 40; i++) {
        feedAfterRo = (await api('GET', '/api/feed')).body['items'] as typeof feedAfterRo
        if (feedAfterRo.some(f => f.meta?.briefing && f.text.includes('version=1'))) break
        await new Promise(r => setTimeout(r, 50))
      }
      expect(feedAfterRo.filter(f => f.kind === 'delivery')).toHaveLength(0)
      expect(feedAfterRo.some(f => f.meta?.briefing && f.text.includes('version=1') && f.meta?.sourceTasks?.some(t => t.id === roTask!.id))).toBe(true)

      // 3) 重轨编码任务（Worktree + 审批挂起唤醒 + agent_before_settle 验证重试 + 持久化交付卡 + 轨迹查询）
      const startCode = await api('POST', '/api/tasks', {
        mode: 'coding',
        title: '升级版本并验证',
        prompt: '把 app.txt 改成 version=2',
        workspaceId: 'demo',
        verifyCommands: ['test -f verified.txt'],
      })
      expect(startCode.status).toBe(202)
      const codeTaskId = String(startCode.body['id'])

      // 等待审批挂起并通过 HTTP 拒绝危险 rm -rf
      let pendingRulingId = ''
      for (let i = 0; i < 60; i++) {
        const rl = await api('GET', '/api/rulings?status=pending')
        const hit = (rl.body['items'] as Array<{ id: string; taskId?: string }>).find(r => r.taskId === codeTaskId)
        if (hit) { pendingRulingId = hit.id; break }
        await new Promise(r => setTimeout(r, 25))
      }
      expect(pendingRulingId).toBeTruthy()
      const dec = await api('POST', `/api/rulings/${pendingRulingId}`, { decision: 'reject', note: '禁止删文件' })
      expect(dec.status).toBe(200)

      const finishedCode = await host.tasks.waitFor(codeTaskId)
      expect(finishedCode?.status).toBe('completed')
      expect(finishedCode?.editMode).toBe('worktree')
      expect(finishedCode?.workDir).not.toBe(repoDir)
      expect(finishedCode?.delivery?.patches.some(p => p.patch.includes('+version=2'))).toBe(true)
      expect(finishedCode?.delivery?.verifyResults[0]?.exitCode).toBe(0)
      expect(readFileSync(join(repoDir, 'app.txt'), 'utf8')).toBe('version=1\n') // 主仓库未脏

      // 无损轨迹查询包含被拒工具拦截事件且保留脱敏后的原始 input
      const traceRes = await api('GET', `/api/tasks/${codeTaskId}/trace`)
      const traceEvents = traceRes.body['events'] as Array<{ type: string; data?: Record<string, unknown> }>
      const blocked = traceEvents.find(e => e.type === 'trace/trace_tool_blocked')
      expect(blocked).toBeTruthy()
      expect(blocked?.data?.['input']).toBeTruthy()

      // 4) 原地修改模式（editMode: 'in-place'）直接改主仓库不建 Worktree
      const startInPlace = await api('POST', '/api/tasks', {
        mode: 'coding',
        title: '原地小改',
        prompt: 'INPLACE_ONLY 把 app.txt 改为 version=inplace',
        workspaceId: 'demo',
        editMode: 'in-place',
      })
      const inPlaceDone = await host.tasks.waitFor(String(startInPlace.body['id']))
      expect(inPlaceDone?.status).toBe('completed')
      expect(inPlaceDone?.editMode).toBe('in-place')
      expect(inPlaceDone?.workDir).toBe(repoDir)
      expect(readFileSync(join(repoDir, 'app.txt'), 'utf8')).toBe('version=inplace\n')

      // 5) SSE 断线重放 sinceSeq=0 包含 chat.delta 与 task.completed
      const sseCtrl = new AbortController()
      const sseRes = await fetch(`${base}/api/events/stream?sinceSeq=0`, { signal: sseCtrl.signal })
      const reader = sseRes.body!.getReader()
      const decoder = new TextDecoder()
      let sseText = ''
      for (let i = 0; i < 8 && !sseText.includes('event: task.completed'); i++) {
        const { value, done } = await reader.read()
        if (done) break
        sseText += decoder.decode(value, { stream: true })
      }
      sseCtrl.abort()
      expect(sseText).toContain('event: chat.delta')
      expect(sseText).toContain('event: task.completed')
    } finally {
      await server.close()
      await host.close()
    }
  }, 20_000)
})
