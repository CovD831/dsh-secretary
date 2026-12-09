/** Stage 5B · Real-Repo E2E 实测暴露的 4 处真实生产 Bug 红绿回归测试。 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { loadDepositPackage } from '../src/judgement/deposit.ts'
import { buildDepositExtension } from '../src/modules/deposit-runtime.ts'
import { SettingsSchema, type Settings } from '../src/policy.ts'
import { RuntimeEventBus } from '../src/runtime/event-bus.ts'
import * as gitDiff from '../src/runtime/git-diff.ts'
import { ProviderManager } from '../src/runtime/providers.ts'
import { RulingManager } from '../src/runtime/rulings.ts'
import { buildSandboxChildEnv, createSandboxedBashOperations, isOsSandboxAvailable } from '../src/runtime/sandbox.ts'
import { TaskRunner } from '../src/runtime/workers.ts'
import { createSpineAppender, ensureSpineSchema } from '../src/spine/index.ts'
import { StateStore } from '../src/storage/state-store.ts'

const temps: string[] = []
const servers: Server[] = []

function mkTmp(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  temps.push(dir)
  return dir
}

function initGitRepo(dir: string): void {
  mkdirSync(join(dir, 'src'), { recursive: true })
  writeFileSync(join(dir, 'src', 'app.ts'), 'export const app = 1\n', 'utf8')
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 't@t.local'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'Tester'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' })
}

async function startMockServer(handler: (body: Record<string, unknown>, reqIndex: number) => { status?: number; chunks?: unknown[]; delayMs?: number }) {
  let idx = 0
  const srv = createServer((req, res) => {
    let raw = ''
    req.on('data', c => { raw += c })
    req.on('end', async () => {
      const cur = idx++
      const body = JSON.parse(raw || '{}') as Record<string, unknown>
      const out = handler(body, cur)
      if (out.delayMs) await new Promise(r => setTimeout(r, out.delayMs))
      res.writeHead(out.status ?? 200, { 'content-type': 'text/event-stream; charset=utf-8' })
      for (const c of out.chunks ?? []) res.write(`data: ${JSON.stringify(c)}\n\n`)
      res.write('data: [DONE]\n\n')
      res.end()
    })
  })
  servers.push(srv)
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', () => r()))
  return (srv.address() as { port: number }).port
}

const baseSettings = (models: Settings['models'] = {}): Settings => ({
  paused: false,
  approvalMode: 'smart-auto',
  briefingMode: 'receipt',
  models,
  workspaces: [],
})

afterEach(async () => {
  vi.restoreAllMocks()
  while (servers.length) {
    const s = servers.pop()!
    s.closeAllConnections()
    await new Promise<void>(r => s.close(() => r()))
  }
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true })
})

describe('Stage 5B E2E 4-bug regressions', () => {
  it('Bug 1: 已配轻量 secretary 直接复用到 fastWorker/dreamer；有价轻量模型严格优先于 0 成本模型', async () => {
    const dir = mkTmp('s5b-fix1-')
    const pm = await ProviderManager.create(join(dir, 's1'))
    pm.upsertProvider({
      id: 'pinhaozhan',
      name: 'Relay',
      api: 'openai-completions',
      baseUrl: 'https://relay.example.com/v1',
      apiKey: 'sk-test',
      models: [
        { id: 'openpangu-2.0-flash', name: 'OpenPangu 2.0 Flash', cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
        { id: 'deepseek-v4.1-flash', name: 'DeepSeek v4.1 Flash', cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
        { id: 'claude-opus-4-6', name: 'Claude Opus 4.6' },
      ],
    })

    // 1a. secretary 本身已是轻量 -flash，未配 fastWorker/dreamer 时绝不能换去 openpangu-2.0-flash
    const secLightSettings = baseSettings({ secretary: { provider: 'pinhaozhan', model: 'deepseek-v4.1-flash' } })
    const fast = pm.resolveRoleModelDetailed('fastWorker', secLightSettings)
    expect(fast?.model.id).toBe('deepseek-v4.1-flash')
    expect(fast?.tier).toBe('lightweight')
    expect(fast?.fallbackToFlagship).toBe(false)
    expect(fast?.roleConfig).toEqual({ provider: 'pinhaozhan', model: 'deepseek-v4.1-flash' })

    const dreamer = pm.resolveRoleModelDetailed('dreamer', secLightSettings)
    expect(dreamer?.model.id).toBe('deepseek-v4.1-flash')
    expect(dreamer?.tier).toBe('lightweight')
    expect(dreamer?.fallbackToFlagship).toBe(false)

    // 1b. secretary 为旗舰时，已知有价轻量模型严格优先于同 Provider 排在第一的 0 成本模型
    const pmCross = await ProviderManager.create(join(dir, 's2'))
    pmCross.upsertProvider({
      id: 'relay',
      name: 'Relay',
      api: 'openai-completions',
      baseUrl: 'https://relay.example.com/v1',
      apiKey: 'sk-test',
      models: [
        { id: 'openpangu-2.0-flash', name: 'OpenPangu 2.0 Flash', cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
        { id: 'flagship-pro', name: 'Flagship Pro', cost: { input: 10, output: 30, cacheRead: 0, cacheWrite: 0 } },
      ],
    })
    pmCross.upsertProvider({
      id: 'priced',
      name: 'Priced',
      api: 'anthropic-messages',
      baseUrl: 'https://api.anthropic.com/v1',
      apiKey: 'sk-test',
      models: [
        { id: 'claude-haiku-4-5', name: 'Claude Haiku 4.5', cost: { input: 0.8, output: 4, cacheRead: 0, cacheWrite: 0 } },
      ],
    })
    const flagshipSettings = baseSettings({ secretary: { provider: 'relay', model: 'flagship-pro' } })
    const pricedFast = pmCross.resolveRoleModelDetailed('fastWorker', flagshipSettings)
    expect(pricedFast?.model.provider).toBe('priced')
    expect(pricedFast?.model.id).toBe('claude-haiku-4-5')
    expect(pricedFast?.tier).toBe('lightweight')

    // 1c. 无任何有价轻量模型时，仍兼容纯自定义 0 成本轻量候选
    const pmZero = await ProviderManager.create(join(dir, 's3'))
    pmZero.upsertProvider({
      id: 'custom-zero',
      name: 'CustomZero',
      api: 'openai-completions',
      baseUrl: 'https://custom.example.com/v1',
      apiKey: 'sk-test',
      models: [
        { id: 'custom-flagship', name: 'Flagship', cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
        { id: 'custom-mini', name: 'Mini', cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
      ],
    })
    const zeroFast = pmZero.resolveRoleModelDetailed('fastWorker', baseSettings({ secretary: { provider: 'custom-zero', model: 'custom-flagship' } }))
    expect(zeroFast?.model.id).toBe('custom-mini')
    expect(zeroFast?.tier).toBe('lightweight')
  })

  it('Bug 2: Seatbelt 重定向包管理器缓存目录至 tempDir/pm-cache，真机可写且 .env 仍被拦截', async () => {
    const env = buildSandboxChildEnv({ PATH: '/usr/bin' }, '/tmp/sb-temp')
    for (const key of ['XDG_CACHE_HOME', 'XDG_DATA_HOME', 'XDG_CONFIG_HOME', 'npm_config_cache', 'PNPM_HOME', 'COREPACK_HOME'] as const) {
      expect(env[key]).toBeTruthy()
      expect(env[key]!.startsWith('/tmp/sb-temp/pm-cache')).toBe(true)
    }

    if (!isOsSandboxAvailable()) return

    const root = mkTmp('s5b-fix2-')
    const workDir = join(root, 'repo')
    const tempDir = join(root, 'task-tmp')
    mkdirSync(workDir, { recursive: true })
    writeFileSync(join(workDir, '.env'), 'SECRET_CANARY=s5b_must_not_leak\n', 'utf8')

    const sb = createSandboxedBashOperations(workDir, { tempDir, requireOsSandbox: true })
    expect(sb.mode).toBe('macos-seatbelt')

    let out = ''
    const writeRes = await sb.operations.exec(
      'for d in "$XDG_CACHE_HOME" "$XDG_DATA_HOME" "$XDG_CONFIG_HOME" "$npm_config_cache" "$PNPM_HOME" "$COREPACK_HOME"; do mkdir -p "$d" && echo ok > "$d/probe.txt"; done && pnpm --version',
      workDir,
      { onData: b => { out += b.toString('utf8') } },
    )
    expect(writeRes.exitCode, out).toBe(0)
    expect(existsSync(join(tempDir, 'pm-cache', 'probe.txt'))).toBe(true)

    let envOut = ''
    const envRes = await sb.operations.exec('cat .env', workDir, { onData: b => { envOut += b.toString('utf8') } })
    expect(envRes.exitCode).not.toBe(0)
    expect(envOut).not.toContain('s5b_must_not_leak')
  })

  it('Bug 3: 挂载 deposit:verify.diff-review 时 observe-fast、observe-async 与 active 均补齐 delivery.diffReview 与 M0', async () => {
    const root = mkTmp('s5b-fix3-')
    const repo = join(root, 'repo')
    initGitRepo(repo)
    const depositPkg = await loadDepositPackage(resolve(process.cwd(), 'deposits', 'verify-diff-review'))
    expect(depositPkg.admission.admitted).toBe(true)

    const port = await startMockServer(body => {
      const msgs = (body['messages'] as Array<{ role?: string; content?: unknown }>) ?? []
      const text = JSON.stringify(msgs)
      const toolResults = msgs.filter(m => m.role === 'tool').length
      // 独立审阅器会话（无 tools）走这里
      if (!Array.isArray(body['tools']) || (body['tools'] as unknown[]).length === 0) {
        return {
          delayMs: text.includes('ELEVATED_CHANGE') ? 160 : 0,
          chunks: [{
            id: 'rev1', object: 'chat.completion.chunk', created: 1, model: 'm1',
            choices: [{ index: 0, delta: { role: 'assistant', content: JSON.stringify({ verdict: 'approve', summary: 'deposit review ok', findings: [] }) }, finish_reason: 'stop' }],
          }],
        }
      }
      if (toolResults === 0) {
        const content = text.includes('ELEVATED_CHANGE')
          ? Array.from({ length: 40 }, (_, i) => `export const line${i} = ${i}`).join('\n')
          : 'export const app = 2\n'
        return {
          chunks: [{
            id: 'w1', object: 'chat.completion.chunk', created: 1, model: 'm1',
            choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'cw', type: 'function', function: { name: 'write', arguments: JSON.stringify({ path: 'src/app.ts', content }) } }] }, finish_reason: 'tool_calls' }],
          }],
        }
      }
      return {
        chunks: [{ id: 'w2', object: 'chat.completion.chunk', created: 1, model: 'm1', choices: [{ index: 0, delta: { role: 'assistant', content: 'CODED_DONE' }, finish_reason: 'stop' }] }],
      }
    })

    const stateDir = join(root, 'state')
    mkdirSync(stateDir, { recursive: true })
    const store = new StateStore(join(stateDir, 'state.sqlite'))
    ensureSpineSchema(store.db)
    const bus = new RuntimeEventBus()
    const appender = createSpineAppender(store, { kick: () => {} })
    const providers = await ProviderManager.create(stateDir)
    const rulings = new RulingManager(store, appender, bus)
    providers.upsertProvider({ id: 'mock', name: 'M', api: 'openai-completions', baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'sk-test', models: [{ id: 'm1', name: 'm1' }] })
    let stage: 'observe' | 'active' = 'observe'
    const settings = SettingsSchema.parse({
      approvalMode: 'full-trust',
      models: { codingWorker: { provider: 'mock', model: 'm1' }, fastWorker: { provider: 'mock', model: 'm1' } },
      workspaces: [{ id: 'ws1', repository: repo, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'worktree' }],
    })
    const runner = new TaskRunner({
      stateDir, sessionsDir: join(stateDir, 'sessions'), memoryDir: join(stateDir, 'memory'),
      store, appender, bus, providers, rulings, getSettings: () => settings, getDiffReviewStage: () => stage,
      getExtraExtensions: ctx => {
        if (ctx.mode !== 'coding') return []
        const ext = buildDepositExtension(
          { id: 'verify.diff-review', name: 'verify.diff-review', kind: 'deposit', stage, path: '', hooks: ['agent_before_settle'], hasCases: true },
          depositPkg,
          () => {},
          { taskId: ctx.taskId, workDir: ctx.workDir, ...(ctx.taskPrompt !== undefined ? { taskPrompt: ctx.taskPrompt } : {}), ...(ctx.runDiffReview ? { runDiffReview: ctx.runDiffReview } : {}) },
        )
        return ext ? [ext] : []
      },
    })

    try {
      // 3a. observe + fast tier（未触发 runDiffReview）：必须诚实落盘 allow/fast 与 M0 diff_review.recorded
      const tFast = await runner.start({ mode: 'coding', title: 'dep-obs-fast', prompt: 'FAST_CHANGE src/app.ts', workspaceId: 'ws1' })
      const dFast = await runner.waitFor(tFast.id)
      expect(dFast?.status).toBe('completed')
      expect(dFast?.delivery?.diffReview).toMatchObject({ kind: 'allow', tier: 'fast', harness: 'pi', mode: 'observe' })
      const fastRow = store.db.prepare('SELECT value FROM event_spine WHERE id = ?').get(`diff_review:${tFast.id}:sync`) as { value: string } | undefined
      expect(fastRow).toBeDefined()
      expect(JSON.parse(fastRow!.value).payload).toMatchObject({ kind: 'allow', tier: 'fast', mode: 'observe' })

      // 3b. observe + elevated tier（异步后台）：同步先写 observe-async，后台完成后补齐 allow 与 :observe M0
      const tObs = await runner.start({ mode: 'coding', title: 'dep-obs-async', prompt: 'ELEVATED_CHANGE src/app.ts', workspaceId: 'ws1' })
      const dObs = await runner.waitFor(tObs.id)
      expect(dObs?.status).toBe('completed')
      expect(dObs?.delivery?.diffReview).toMatchObject({ kind: 'unmeasured', cause: 'observe-async', mode: 'observe' })
      for (let i = 0; i < 60; i++) {
        if (runner.get(tObs.id)?.delivery?.diffReview?.kind === 'allow') break
        await new Promise(r => setTimeout(r, 25))
      }
      expect(runner.get(tObs.id)?.delivery?.diffReview).toMatchObject({ kind: 'allow', mode: 'observe', harness: 'pi', detail: 'deposit review ok' })
      const obsFinalRow = store.db.prepare('SELECT value FROM event_spine WHERE id = ?').get(`diff_review:${tObs.id}:observe`) as { value: string } | undefined
      expect(obsFinalRow).toBeDefined()
      expect(JSON.parse(obsFinalRow!.value).payload).toMatchObject({ kind: 'allow', mode: 'observe' })

      // 3c. active + elevated tier（同步）：结单即带真实 allow 与 :sync M0
      stage = 'active'
      const tAct = await runner.start({ mode: 'coding', title: 'dep-active', prompt: 'ELEVATED_CHANGE src/app.ts', workspaceId: 'ws1' })
      const dAct = await runner.waitFor(tAct.id)
      expect(dAct?.status).toBe('completed')
      expect(dAct?.delivery?.diffReview).toMatchObject({ kind: 'allow', mode: 'active', harness: 'pi', detail: 'deposit review ok' })
      const actRow = store.db.prepare('SELECT value FROM event_spine WHERE id = ?').get(`diff_review:${tAct.id}:sync`) as { value: string } | undefined
      expect(actRow).toBeDefined()
      expect(JSON.parse(actRow!.value).payload).toMatchObject({ kind: 'allow', mode: 'active' })
    } finally {
      await runner.shutdown()
      store.close()
    }
  }, 15_000)

  it('Bug 4: collectForkPointChangedFiles 退化返回 [] 时，changedFiles 与 patches 做去重并集且过滤垃圾路径', async () => {
    const root = mkTmp('s5b-fix4-')
    const repo = join(root, 'repo')
    initGitRepo(repo)
    const port = await startMockServer(body => {
      const msgs = (body['messages'] as Array<{ role?: string }>) ?? []
      if (msgs.filter(m => m.role === 'tool').length === 0) {
        return {
          chunks: [{
            id: 'p1', object: 'chat.completion.chunk', created: 1, model: 'm1',
            choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'ce', type: 'function', function: { name: 'write', arguments: JSON.stringify({ path: './src/app.ts', content: 'export const app = 99\n' }) } }] }, finish_reason: 'tool_calls' }],
          }],
        }
      }
      return {
        chunks: [{ id: 'p2', object: 'chat.completion.chunk', created: 1, model: 'm1', choices: [{ index: 0, delta: { role: 'assistant', content: 'PATCH_DONE' }, finish_reason: 'stop' }] }],
      }
    })

    // 模拟返工轮 git diff --name-only 超时被吞成 []
    vi.spyOn(gitDiff, 'collectForkPointChangedFiles').mockResolvedValue([])

    const stateDir = join(root, 'state')
    mkdirSync(stateDir, { recursive: true })
    const store = new StateStore(join(stateDir, 'state.sqlite'))
    ensureSpineSchema(store.db)
    const bus = new RuntimeEventBus()
    const appender = createSpineAppender(store, { kick: () => {} })
    const providers = await ProviderManager.create(stateDir)
    const rulings = new RulingManager(store, appender, bus)
    providers.upsertProvider({ id: 'mock', name: 'M', api: 'openai-completions', baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'sk-test', models: [{ id: 'm1', name: 'm1' }] })
    const settings = SettingsSchema.parse({
      approvalMode: 'full-trust',
      models: { codingWorker: { provider: 'mock', model: 'm1' } },
      workspaces: [{ id: 'ws1', repository: repo, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'worktree' }],
    })
    const runner = new TaskRunner({
      stateDir, sessionsDir: join(stateDir, 'sessions'), memoryDir: join(stateDir, 'memory'),
      store, appender, bus, providers, rulings, getSettings: () => settings, getDiffReviewStage: () => 'disabled',
    })

    try {
      const started = await runner.start({ mode: 'coding', title: 'fix4-union', prompt: 'update src/app.ts', workspaceId: 'ws1' })
      const done = await runner.waitFor(started.id)
      expect(done?.status).toBe('completed')
      expect(done?.delivery?.patches.map(p => p.path)).toContain('./src/app.ts')
      expect(done?.delivery?.changedFiles).toEqual(['src/app.ts'])
    } finally {
      await runner.shutdown()
      store.close()
    }
  }, 15_000)
})
