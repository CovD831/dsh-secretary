import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { parseCliFlags } from '../src/cli.ts'
import { createBackendApp } from '../src/index.ts'
import { writeMemoryPage, matchesTriggerKeys } from '../src/memory/index.ts'
import { readUnextractedSessionWindow } from '../src/memory/session-window.ts'
import { createDeclarativeGuardModule, createPlaybookModule } from '../src/modules/depositor.ts'
import { ModuleManager } from '../src/modules/loader.ts'
import { buildSandboxChildEnv } from '../src/runtime/sandbox.ts'
import { filterTransientChangedFiles, gitChangedFiles } from '../src/runtime/workers.ts'
import type { SpineAppender } from '../src/spine/types.ts'
import { StateStore } from '../src/storage/state-store.ts'
import type { TraceEvent, TracePersistenceLike } from '../src/trace/types.ts'

const temps: string[] = []
const apps: Array<{ close: () => Promise<void> }> = []

function mkTmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  temps.push(d)
  return d
}

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close()
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('Wave 2 backend hourglass-waist hardening', () => {
  it('并行创建 Guard(active) 与 Playbook(active) 不再竞态降级，保留中文展示名且 verify. 前缀去重', async () => {
    const dir = mkTmp('v3-waist-mod-')
    const store = new StateStore(join(dir, 'state.json'))
    const appender: SpineAppender = { append: () => ({ seq: 1, id: '1' }) }
    const modDir = join(dir, 'modules')
    const manager = new ModuleManager({ moduleDirs: [modDir], store, appender })

    const [guardRes, pbRes] = await Promise.all([
      createDeclarativeGuardModule(manager, {
        id: 'verify.no-lock',
        name: '禁止修改锁文件',
        intent: '禁止直接修改 pnpm-lock.yaml',
        stage: 'active',
        ruleType: 'path_rules',
        forbiddenGlobs: ['**/pnpm-lock.yaml'],
        mustAllowSamples: ['src/app.ts'],
        mustBlockSamples: ['pnpm-lock.yaml'],
      }),
      createPlaybookModule(manager, {
        id: 'code-review-sop',
        name: '代码审查指南',
        stage: 'active',
        content: '# 代码审查指南\n\n先跑测试再合并。',
      }),
    ])

    expect(guardRes.ok).toBe(true)
    expect(pbRes.ok).toBe(true)
    expect(guardRes.module?.id).toBe('verify.no-lock')
    expect(guardRes.module?.stage).toBe('active')
    expect(guardRes.module?.name).toBe('禁止修改锁文件')

    await manager.reload()
    expect(manager.get('verify.no-lock')?.stage).toBe('active')
    expect(manager.get('verify.no-lock')?.name).toBe('禁止修改锁文件')
    expect(manager.get('code-review-sop')?.stage).toBe('active')

    // 确定性并发竞态复现：先切回 observe，再并发执行 reload() 与 setStage('active')；无 opChain 时 reload 旧快照会覆盖回 observe
    await manager.setStage('verify.no-lock', 'observe')
    await Promise.all([manager.reload(), manager.setStage('verify.no-lock', 'active')])
    expect(manager.get('verify.no-lock')?.stage).toBe('active')
  })

  it('MemoryDreamer.runNow 完成后必须清理 inflight，GET /api/memory 返回 dreamer.running === false', async () => {
    const dir = mkTmp('v3-waist-dream-idle-')
    const app = await createBackendApp({ stateDir: dir, includeBuiltinDeposits: false })
    apps.push(app)
    await app.start(0)
    const dreamRes = await fetch(`${app.server.baseUrl()}/api/memory/dream`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: 'sess-dream-test', force: true }),
    })
    expect(dreamRes.status).toBe(200)
    const dreamBody = await dreamRes.json() as { skipped?: boolean; report?: { sessionId?: string } }
    expect(dreamBody.skipped).not.toBe(true)
    expect(dreamBody.report?.sessionId).toBe('sess-dream-test')
    const memRes = await fetch(`${app.server.baseUrl()}/api/memory`)
    expect(memRes.status).toBe(200)
    const memBody = await memRes.json() as { dreamer?: { running?: boolean } }
    expect(memBody.dreamer?.running).toBe(false)
  })

  it('GET /api/memory/recall 返回 residentEntries / triggeredEntries / entries 并容忍畸形 triggerKeys', async () => {
    const dir = mkTmp('v3-waist-recall-')
    const app = await createBackendApp({ stateDir: dir, includeBuiltinDeposits: false })
    apps.push(app)
    await app.start(0)

    const now = new Date().toISOString()
    await writeMemoryPage(app.host.memoryDir, 'm2/profile.md', {
      version: 1,
      layer: 'm2',
      pageKey: 'profile',
      scope: 'global',
      revision: 1,
      updatedAt: now,
      changeLog: [],
      entries: [{
        id: 'm2-polestar',
        scope: 'global',
        clearance: 'private',
        sourceType: 'user_direct',
        taint: 'clean',
        observedAt: now,
        validFrom: now,
        statement: '北极星指标：每轮优先保证三态诚实与低摩擦',
        topicKey: '北极星',
        resident: true,
        sourceRef: { seq: 1, id: '1' },
        confidence: 'stated',
        author: 'boss',
      }],
    })
    await writeMemoryPage(app.host.memoryDir, 'm1/facts.md', {
      version: 1,
      layer: 'm1',
      pageKey: 'facts',
      scope: 'global',
      revision: 1,
      updatedAt: now,
      changeLog: [],
      entries: [
        {
          id: 'm1-trig',
          scope: 'global',
          clearance: 'workspace',
          sourceType: 'user_direct',
          taint: 'clean',
          observedAt: now,
          validFrom: now,
          statement: '北极星项目使用 pnpm check 全量门禁',
          triggerKeys: { primary: ['北极星'] },
          sourceRef: { seq: 2, id: '2' },
          confidence: 'stated',
          author: 'boss',
        },
        {
          id: 'm1-malformed',
          scope: 'global',
          clearance: 'workspace',
          sourceType: 'session',
          taint: 'clean',
          observedAt: now,
          validFrom: now,
          statement: '畸形 triggerKeys 不应炸掉召回接口',
          triggerKeys: ['legacy-array'] as unknown as { primary: string[] },
          sourceRef: { seq: 3, id: '3' },
          confidence: 'stated',
          author: 'boss',
        },
      ],
    })

    expect(matchesTriggerKeys('北极星', ['legacy-array'] as unknown as { primary: string[] })).toBe(false)

    const res = await fetch(`${app.server.baseUrl()}/api/memory/recall?q=${encodeURIComponent('北极星')}`)
    expect(res.status).toBe(200)
    const body = await res.json() as {
      entries: Array<{ id: string }>
      residentEntries: Array<{ id: string }>
      triggeredEntries: Array<{ id: string }>
      retrievedEntries: Array<{ id: string }>
    }
    expect(body.residentEntries.map(e => e.id)).toContain('m2-polestar')
    expect(body.triggeredEntries.map(e => e.id)).toContain('m1-trig')
    expect(body.entries.map(e => e.id)).toEqual(expect.arrayContaining(['m2-polestar', 'm1-trig']))
  })

  it('readUnextractedSessionWindow 跳过 [系统通知：...] 合成简报轮次防止 Dream 自我注入', async () => {
    const events: TraceEvent[] = [
      {
        seq: 1,
        time: 1_700_000_000_000,
        type: 'user/message',
        data: { content: '我喜欢用简洁中文汇报' },
      },
      {
        seq: 2,
        time: 1_700_000_001_000,
        type: 'user/message',
        data: { content: '[系统通知：后台任务已完成，请按 BLUF 风格向老板简短汇报结果]' },
      },
      {
        seq: 3,
        time: 1_700_000_002_000,
        type: 'assistant/message',
        data: { message: { content: [{ type: 'text', text: '收到，已完成检查。' }] } },
      },
    ]
    const persistence: TracePersistenceLike = {
      flush: async () => {},
      open: async () => ({
        read: async (offset: number, limit: number) => ({
          events: events.slice(offset, offset + limit),
          total: events.length,
        }),
        [Symbol.asyncDispose]: async () => {},
      }),
    }

    const slice = await readUnextractedSessionWindow(persistence, 'sess-1', { afterSeq: 0 })
    expect(slice.lines.map(l => l.seq)).toEqual([1, 3])
    expect(slice.lines.some(l => l.text.includes('[系统通知：'))).toBe(false)
  })

  it('PATCH /api/settings 支持设置 maxTaskTokens 并在传入 null 或 0 时清空回无限', async () => {
    const dir = mkTmp('v3-waist-settings-')
    const app = await createBackendApp({ stateDir: dir, includeBuiltinDeposits: false })
    apps.push(app)
    await app.start(0)

    const setRes = await fetch(`${app.server.baseUrl()}/api/settings`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ maxTaskTokens: 65000 }),
    })
    expect(setRes.status).toBe(200)
    expect((await setRes.json() as { maxTaskTokens?: number }).maxTaskTokens).toBe(65000)

    const clearNullRes = await fetch(`${app.server.baseUrl()}/api/settings`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ maxTaskTokens: null }),
    })
    expect(clearNullRes.status).toBe(200)
    expect((await clearNullRes.json() as { maxTaskTokens?: number }).maxTaskTokens).toBeUndefined()

    const setAgain = await fetch(`${app.server.baseUrl()}/api/settings`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ maxTaskTokens: 12000 }),
    })
    expect((await setAgain.json() as { maxTaskTokens?: number }).maxTaskTokens).toBe(12000)

    const clearZeroRes = await fetch(`${app.server.baseUrl()}/api/settings`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ maxTaskTokens: 0 }),
    })
    expect(clearZeroRes.status).toBe(200)
    expect((await clearZeroRes.json() as { maxTaskTokens?: number }).maxTaskTokens).toBeUndefined()
  })

  it('parseCliFlags 同时支持 --flag=value 与空格分隔 --flag value', () => {
    const spaced = parseCliFlags(['--state-dir', '/tmp/x', '--port', '1234', '--modules-dir', '/m1', '--modules-dir', '/m2', '--lines', '80', '--open'])
    expect(spaced).toEqual({
      stateDir: '/tmp/x',
      port: 1234,
      modDirs: ['/m1', '/m2'],
      lines: 80,
      open: true,
      mobile: false,
      noBuiltinDeposits: false,
      positionals: [],
    })

    const eq = parseCliFlags(['--state-dir=/tmp/x', '--port=1234', '--modules-dir=/m1', '--lines=80', '--no-builtin-deposits', '--mobile'])
    expect(eq).toEqual({
      stateDir: '/tmp/x',
      port: 1234,
      modDirs: ['/m1'],
      lines: 80,
      open: false,
      mobile: true,
      noBuiltinDeposits: true,
      positionals: [],
    })
  })

  it('sandbox 注入 PYTHONDONTWRITEBYTECODE=1 且 gitChangedFiles 过滤 __pycache__/ 与 .DS_Store', async () => {
    const env = buildSandboxChildEnv({ PATH: '/usr/bin' }, '/tmp/task-tmp')
    expect(env['PYTHONDONTWRITEBYTECODE']).toBe('1')
    expect(env['TMPDIR']).toBe('/tmp/task-tmp')
    expect(buildSandboxChildEnv({ PATH: '/usr/bin' })['PYTHONDONTWRITEBYTECODE']).toBe('1')

    expect(filterTransientChangedFiles([
      'src/app.py',
      'src/__pycache__/app.cpython-312.pyc',
      '__pycache__/foo.pyc',
      'mod.pyo',
      '.DS_Store',
      'sub/.DS_Store',
    ])).toEqual(['src/app.py'])

    const repo = mkTmp('v3-waist-git-')
    execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, stdio: 'ignore' })
    mkdirSync(join(repo, 'pkg'), { recursive: true })
    writeFileSync(join(repo, 'pkg', 'main.py'), 'print("v1")\n', 'utf8')
    execFileSync('git', ['add', 'pkg/main.py'], { cwd: repo, stdio: 'ignore' })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' })
    mkdirSync(join(repo, 'pkg', '__pycache__'), { recursive: true })
    writeFileSync(join(repo, 'pkg', '__pycache__', 'mod.cpython-312.pyc'), 'pyc', 'utf8')
    writeFileSync(join(repo, '.DS_Store'), 'junk', 'utf8')
    writeFileSync(join(repo, 'pkg', 'main.py'), 'print("ok")\n', 'utf8')

    const changed = await gitChangedFiles(repo)
    expect(changed).toEqual(['pkg/main.py'])
  })
})
