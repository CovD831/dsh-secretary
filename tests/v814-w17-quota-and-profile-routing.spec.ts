import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SettingsSchema, type Settings } from '../src/policy.ts'
import { resolveAgentProfile } from '../src/runtime/profiles.ts'
import { ProviderManager } from '../src/runtime/providers.ts'
import { RuntimeEventBus } from '../src/runtime/event-bus.ts'
import { SecretaryHost } from '../src/runtime/secretary-host.ts'
import { createWorkerGuardExtension, type TaskRecord, type VerifyCommandOutcome } from '../src/runtime/worker-guard.ts'
import { executePiTask } from '../src/runtime/worker-pi-exec.ts'
import { WorkflowRunner } from '../src/runtime/workflows/index.ts'

const temps: string[] = []
const cleanups: Array<() => Promise<void> | void> = []

function makeTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}

async function startMockUpstream(handler: (req: IncomingMessage, body: string, res: ServerResponse) => void) {
  const srv = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => handler(req, Buffer.concat(chunks).toString('utf8'), res))
  })
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', r))
  const port = (srv.address() as { port: number }).port
  const close = () => { srv.closeAllConnections?.(); return new Promise<void>(r => srv.close(() => r())) }
  cleanups.push(close)
  return { url: `http://127.0.0.1:${port}`, close }
}

function sendOaiSse(res: ServerResponse, text: string, model: string): void {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  res.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] })}\n\n`)
  res.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta: { content: text }, finish_reason: null }] })}\n\n`)
  res.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 9, completion_tokens: 3, total_tokens: 12 } })}\n\n`)
  res.write('data: [DONE]\n\n')
  res.end()
}

afterEach(async () => {
  while (cleanups.length) {
    try { await cleanups.pop()!() } catch { /* ignore */ }
  }
  while (temps.length) {
    try { rmSync(temps.pop()!, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

describe('v8.14 W17 Cluster 1: 模型报错跳过结单前校验 & 工作流评审角色/备用回退', () => {
  it('createWorkerGuardExtension 在 assistant stopReason=error/aborted 时跳过 verifyCommands，仅正常 stop 触发校验', async () => {
    let execCalls = 0
    const verifyResults: VerifyCommandOutcome[] = []
    const handlers = new Map<string, (ev: unknown) => Promise<unknown> | unknown>()
    const ext = createWorkerGuardExtension({
      task: {
        id: 'tk-err-skip', mode: 'coding', title: 't', prompt: 'p', workDir: '/tmp',
        editMode: 'worktree', status: 'running', createdAt: new Date().toISOString(),
      },
      approvalMode: 'smart-auto',
      verifyCommands: ['node --test'],
      sandboxOps: {
        exec: async () => {
          execCalls += 1
          return { exitCode: 1, killed: false }
        },
      },
      signal: new AbortController().signal,
      bus: new RuntimeEventBus(),
      rulings: {} as never,
      setStatus: () => undefined,
      patches: [],
      verifyResults,
    })
    const fn = typeof ext === 'function' ? ext : ext.factory
    fn({ on: (name: string, cb: (ev: unknown) => Promise<unknown> | unknown) => { handlers.set(name, cb) } } as never)

    await handlers.get('message_end')?.({ message: { role: 'assistant', stopReason: 'error', errorMessage: '429 rate_limit_exceeded' } })
    const resOnError = await handlers.get('agent_before_settle')?.({})
    expect(resOnError).toBeUndefined()
    expect(execCalls).toBe(0)

    await handlers.get('message_end')?.({ message: { role: 'assistant', stopReason: 'stop' } })
    const resOnStop = await handlers.get('agent_before_settle')?.({}) as { continue?: boolean; entries?: Array<{ customType: string }> } | undefined
    expect(execCalls).toBe(1)
    expect(resOnStop?.continue).toBe(true)
    expect(resOnStop?.entries?.[0]?.customType).toBe('verify_failed')
  })

  it('resolveAgentProfile 对未定制 reviewer 预设优先使用 settings.models.reviewer 并标 pinnedModel=false', async () => {
    const dir = makeTmp('v814-prof-')
    const pm = await ProviderManager.create(join(dir, 'state'))
    cleanups.push(() => pm.close())
    pm.upsertProvider({
      id: 'pinhaozhan', name: 'Pinhaozhan', api: 'openai-completions', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'sk-test-1234',
      models: [
        { id: 'qwen3.8-flash', name: 'Qwen' },
        { id: 'deepseek-v4.1-flash', name: 'DeepSeek' },
        { id: 'glm-5.4', name: 'GLM' },
      ],
    })
    const settings = SettingsSchema.parse({
      models: {
        fastWorker: { provider: 'pinhaozhan', model: 'qwen3.8-flash' },
        codingWorker: { provider: 'pinhaozhan', model: 'glm-5.4' },
        reviewer: { provider: 'pinhaozhan', model: 'deepseek-v4.1-flash' },
      },
    })

    const unpinned = resolveAgentProfile('reviewer', settings, { mode: 'readonly', providers: pm })
    expect(unpinned.model).toBe('deepseek-v4.1-flash')
    expect((unpinned as { pinnedModel?: boolean }).pinnedModel).toBe(false)

    const pinnedSettings = SettingsSchema.parse({
      ...settings,
      profiles: { reviewer: { harness: 'pi', provider: 'pinhaozhan', model: 'glm-5.4' } },
    })
    const pinned = resolveAgentProfile('reviewer', pinnedSettings, { mode: 'readonly', providers: pm })
    expect(pinned.model).toBe('glm-5.4')
    expect((pinned as { pinnedModel?: boolean }).pinnedModel).toBe(true)
  })

  it('WorkflowRunner 未显式锁模的 reviewer 步骤走 settings.models.reviewer 且在主模 401/429 时不因 initial.model 遮蔽 fallback', async () => {
    const dir = makeTmp('v814-wf-fb-')
    const repo = join(dir, 'repo')
    mkdirSync(repo, { recursive: true })
    writeFileSync(join(repo, 'README.md'), '# demo\n', 'utf8')

    const seenModels: string[] = []
    const up = await startMockUpstream((_req, body, res) => {
      const parsed = JSON.parse(body || '{}') as { model?: string }
      const m = parsed.model ?? ''
      seenModels.push(m)
      if (m === 'rev-primary') {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: '401 primary rejected' } }))
        return
      }
      sendOaiSse(res, `REVIEWED_BY_${m}`, m)
    })

    const host = await SecretaryHost.create({ stateDir: join(dir, 'state') })
    cleanups.push(() => host.close())
    host.providers.upsertProvider({
      id: 'dom', name: 'Dom', api: 'openai-completions', baseUrl: `${up.url}/v1`, apiKey: 'sk-test-1234',
      models: [
        { id: 'fast-qwen', name: 'Fast' },
        { id: 'rev-primary', name: 'Rev Primary' },
        { id: 'rev-fallback', name: 'Rev Fallback' },
      ],
    })
    const settings: Settings = SettingsSchema.parse({
      workspaces: [{ id: 'demo', repository: repo, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I1', editMode: 'in-place', cowPaths: [], verifyCommands: [] }],
      models: {
        secretary: { provider: 'dom', model: 'fast-qwen' },
        fastWorker: { provider: 'dom', model: 'fast-qwen' },
        codingWorker: { provider: 'dom', model: 'fast-qwen' },
        reviewer: { provider: 'dom', model: 'rev-primary', fallback: { provider: 'dom', model: 'rev-fallback' } },
      },
    })
    host.updateSettings(settings)

    const wf = new WorkflowRunner({
      stateDir: host.stateDir, store: host.store, tasks: host.tasks, rulings: host.rulings, bus: host.bus,
      appender: host.appender, providers: host.providers, getSettings: () => host.getSettings(),
      probeHarnessesFn: async () => [{ id: 'pi', available: true }] as never,
    })

    wf.saveRecipe({
      id: 'w17-rev-fb',
      name: 'W17 Reviewer Fallback Probe',
      description: 'w17 test',
      enabled: true,
      steps: [{ kind: 'agent', id: 'rev', label: '复核', profile: 'reviewer', mode: 'readonly', prompt: '说 OK' }],
    })
    const started = await wf.start({ recipeId: 'w17-rev-fb', input: 'hi', workspaceId: 'demo' })
    const done = await wf.waitFor(started.id)
    expect(done?.status).toBe('completed')
    expect(seenModels).toContain('rev-primary')
    expect(seenModels).toContain('rev-fallback')
    expect(seenModels).not.toContain('fast-qwen')
    expect(done?.steps[0]?.output).toContain('REVIEWED_BY_rev-fallback')

    // Direct executePiTask: profileId='reviewer' selects reviewer role when initial.model is undefined
    const revTask: TaskRecord = {
      id: 'tk-direct-rev', mode: 'readonly', title: 'rev', prompt: 'say ok', workDir: repo,
      editMode: 'in-place', status: 'running', profileId: 'reviewer', createdAt: new Date().toISOString(),
    }
    const out = await executePiTask({
      task: revTask, prompt: revTask.prompt, approvalMode: 'full-trust', verifyCommands: [],
      signal: new AbortController().signal, shutdownSignal: new AbortController().signal,
      maxTurns: 3, maxTokens: 50_000, stateDir: host.stateDir, sessionsDir: host.sessionsDir, memoryDir: host.memoryDir,
      bus: host.bus, appender: host.appender, providers: host.providers, rulings: host.rulings,
      getSettings: () => host.getSettings(), getTask: id => host.tasks.get(id),
      upsert: r => r, finishFailed: (init, error) => ({ ...init, status: 'failed', error }),
      isClosed: () => false, now: () => new Date(), diffReviewStage: 'disabled',
      runDiffReview: async () => ({ status: 'ok', verdict: 'approve', summary: 'skip', findings: [] }),
      registerPiSession: () => {}, unregisterPiSession: () => {},
    })
    expect(out.status).toBe('completed')
    expect(out.delivery?.summary).toContain('REVIEWED_BY_rev-fallback')
  }, 15_000)
})
