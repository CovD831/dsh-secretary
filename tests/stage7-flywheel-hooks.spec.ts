import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createDeclarativeGuardModule } from '../src/modules/depositor.ts'
import { draftGuardFromDiffComment, draftGuardFromRsiProposal, extractPreToolGuardPolicy } from '../src/modules/flywheel.ts'
import { ModuleManager } from '../src/modules/loader.ts'
import { cleanupClaudePreToolHook, prepareClaudePreToolHook } from '../src/runtime/cli-adapters/claude-pretool-hook.ts'
import { runExternalWorker } from '../src/runtime/cli-adapters/registry.ts'
import { RuntimeEventBus } from '../src/runtime/event-bus.ts'
import { executeExternalTask } from '../src/runtime/external-worker-exec.ts'
import type { PostHocDepositEntry } from '../src/runtime/diff-review-pipeline.ts'
import type { TaskRecord } from '../src/runtime/worker-guard.ts'
import { SettingsSchema, type Settings } from '../src/policy.ts'
import type { SpineAppender, SpineDraft } from '../src/spine/types.ts'
import { StateStore } from '../src/storage/state-store.ts'

const temps: string[] = []

function mkTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}

function writeMockCli(dir: string, name: string, body: string): string {
  const p = join(dir, name)
  writeFileSync(p, `#!/usr/bin/env node\n${body}\n`, 'utf8')
  chmodSync(p, 0o755)
  return p
}

function initGitRepo(dir: string): void {
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir })
  mkdirSync(join(dir, 'src'), { recursive: true })
  writeFileSync(join(dir, 'src/a.ts'), 'export const a = 1\n', 'utf8')
  execFileSync('git', ['add', '-A'], { cwd: dir })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir })
}

function runHook(scriptPath: string, stdinText: string) {
  return spawnSync(process.execPath, [scriptPath], { input: stdinText, encoding: 'utf8' })
}

function makeDepositEntry(id: string, stage: PostHocDepositEntry['stage'], rule?: PostHocDepositEntry['manifest']['rule']): PostHocDepositEntry {
  return {
    id,
    stage,
    manifest: {
      id,
      version: 1,
      kind: 'gate',
      point: 'verify.custom' as never,
      trust: 'owner',
      cases: 'cases/',
      params: {},
      prose: 'test',
      ...(rule ? { rule } : {}),
    },
  }
}

afterEach(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('Stage 7 Wave 1B: Deposit Flywheel & Claude 0500 PreToolUse Hook', () => {
  it('draftGuardFromDiffComment 与 draftGuardFromRsiProposal 恒定默认 observe 且通过真实 createDeclarativeGuardModule 红绿+变异门禁', async () => {
    const dir = mkTmp('s7-flywheel-')
    const store = new StateStore(join(dir, 'state.json'))
    const appender: SpineAppender = { append: () => ({ seq: 1, id: '1' }) }
    const manager = new ModuleManager({ moduleDirs: [join(dir, 'modules')], store, appender })

    const drafts = [
      draftGuardFromDiffComment({ path: './src/../src/auth.ts', line: 12, comment: '禁止直接改动鉴权入口文件', taskTitle: 'Auth guard' }),
      draftGuardFromDiffComment({ path: 'src/modules/foo.ts', comment: '限制改动只允许在 src/modules/ 目录内' }),
      draftGuardFromDiffComment({ path: 'scripts/test.sh', line: 5, comment: '禁止使用 || true 或 | tail 吞掉测试退出码' }),
      draftGuardFromDiffComment({ path: 'scripts/clean.sh', comment: '禁止使用 rm -fr 删除目录' }),
      draftGuardFromDiffComment({ path: 'src/api.ts', comment: '修改后请跑 pnpm typecheck 验证' }),
      draftGuardFromRsiProposal({ key: 'policy-probe:secret-path:.env', rootKind: 'policy-probe', category: 'escalation.ruled', summary: 'Worker tried reading .env' }),
      draftGuardFromRsiProposal({ key: 'code-locus:ws1:src/runtime/pay.ts', rootKind: 'code-locus', category: 'worker.tool_error', sharedLoci: ['ws1:src/runtime/pay.ts'], summary: 'Repeated failures on pay.ts' }),
      draftGuardFromRsiProposal({ key: 'gate-contract:verify.command-contract:deny', rootKind: 'gate-contract', category: 'verify', summary: 'Worker swallowed exit code via || true' }),
      draftGuardFromRsiProposal({ category: 'test', summary: 'Run pytest before completing' }),
    ]

    for (const draft of drafts) {
      expect(draft.stage).toBe('observe')
      const res = await createDeclarativeGuardModule(manager, draft)
      expect(res.ok, `${draft.id}: ${res.error ?? ''}`).toBe(true)
      expect(res.selfTest?.ok).toBe(true)
      expect(res.selfTest?.mutationPassed).toBe(true)
      expect(res.module?.stage).toBe('observe')
    }
    const rmGuard = drafts.find(d => d.id.includes('clean'))!
    expect(rmGuard.forbidPatterns?.[0]).toContain('f[a-zA-Z]*r')
  })

  it('extractPreToolGuardPolicy 仅提取 active / enforce 策略并忽略 observe / shadow / disabled', () => {
    const policy = extractPreToolGuardPolicy([
      makeDepositEntry('verify.obs-path', 'observe', { kind: 'path_rules', forbiddenGlobs: ['obs/**'], allowedPrefixes: ['obs-only/'] }),
      makeDepositEntry('verify.shd-cmd', 'shadow', { kind: 'command_check', forbidPatterns: ['echo shadow'] }),
      makeDepositEntry('verify.dis-cc', 'disabled'),
      makeDepositEntry('verify.act-path', 'active', { kind: 'path_rules', forbiddenGlobs: ['secrets/**'], allowedPrefixes: ['src/'] }),
      makeDepositEntry('verify.act-sub', 'active', { kind: 'path_rules', allowedPrefixes: ['src/sub/', 'docs/'] }),
      makeDepositEntry('verify.enf-cmd', 'enforce', { kind: 'command_check', forbidPatterns: ['git\\s+push'] }),
      makeDepositEntry('verify.command-contract', 'enforce'),
    ])
    expect(policy.forbiddenGlobs).toEqual(['secrets/**'])
    expect(policy.allowedPrefixSets).toEqual([['src/'], ['src/sub/', 'docs/']])
    expect(policy.rejectTraversal).toBe(true)
    expect(policy.forbidPatterns).toEqual(['git\\s+push'])
    expect(policy.commandContractEnforce).toBe(true)
  })

  it('prepareClaudePreToolHook 写入 0500 目录与脚本、真实执行 stdin 阻断/放行，并由 cleanupClaudePreToolHook 清理', () => {
    const dir = mkTmp('s7-hook-')
    const stateDir = join(dir, 'state')
    const workDir = join(dir, 'work')
    mkdirSync(join(workDir, 'src'), { recursive: true })

    const prepared = prepareClaudePreToolHook({
      stateDir,
      taskId: 'tk/unsafe:123',
      workDir,
      policy: {
        forbiddenGlobs: ['src/locked.ts', 'secrets/**'],
        allowedPrefixSets: [['src'], ['src/sub', 'docs']],
        rejectTraversal: true,
        forbidPatterns: ['\\bgit\\s+push\\b'],
        commandContractEnforce: true,
      },
      declaredPaths: ['src/sub/ok.ts', 'SRC/sub/ok.ts'],
    })

    expect(prepared.matcher).toBe('Edit|Write|MultiEdit|NotebookEdit|Bash|Read|Grep|Glob')

    expect(prepared.hookDir.startsWith(join(stateDir, 'hooks'))).toBe(true)
    expect(statSync(prepared.hookDir).mode & 0o777).toBe(0o500)
    expect(statSync(prepared.scriptPath).mode & 0o777).toBe(0o500)
    expect(statSync(join(prepared.hookDir, 'policy.json')).mode & 0o777).toBe(0o400)
    expect(prepared.command).toBe(`'${process.execPath}' '${prepared.scriptPath}'`)

    const expectDeny = (payload: unknown) => {
      const r = runHook(prepared.scriptPath, JSON.stringify(payload))
      expect(r.status).toBe(2)
      expect(r.stderr.trim().length).toBeGreaterThan(0)
      const out = JSON.parse(r.stdout) as { hookSpecificOutput?: { hookEventName?: string; permissionDecision?: string; permissionDecisionReason?: string } }
      expect(out.hookSpecificOutput?.hookEventName).toBe('PreToolUse')
      expect(out.hookSpecificOutput?.permissionDecision).toBe('deny')
      expect(out.hookSpecificOutput?.permissionDecisionReason?.length).toBeGreaterThan(0)
    }

    // (a) 硬红线：.env*, ~/.ssh, ~/.dsh, sandbox-exec, osascript + Grep/Glob/NotebookEdit
    expectDeny({ tool_name: 'Write', tool_input: { file_path: join(workDir, '.env.local') } })
    expectDeny({ tool_name: 'Read', tool_input: { file_path: '~/.ssh/id_rsa' } })
    expectDeny({ tool_name: 'Grep', tool_input: { path: join(workDir, '.env') } })
    expectDeny({ tool_name: 'Glob', tool_input: { path: '~/.ssh' } })
    expectDeny({ tool_name: 'NotebookEdit', tool_input: { notebook_path: join(workDir, 'docs/nb.ipynb') } })
    expectDeny({ tool_name: 'Bash', tool_input: { command: 'cat .env' } })
    expectDeny({ tool_name: 'Bash', tool_input: { command: 'cat .env.production.local' } })
    expectDeny({ tool_name: 'Bash', tool_input: { command: 'ls ~/.dsh/config.json' } })
    expectDeny({ tool_name: 'Bash', tool_input: { command: 'sandbox-exec -p p ls' } })
    expectDeny({ tool_name: 'Bash', tool_input: { command: 'osascript -e \'do shell script "id"\'' } })

    // (b) path_rules: forbiddenGlobs, allowedPrefixes 边界防 src-evil/, traversal, symlink 指向 .env
    expectDeny({ tool_name: 'Edit', tool_input: { file_path: join(workDir, 'src/locked.ts') } })
    expectDeny({ tool_name: 'Write', tool_input: { file_path: join(workDir, 'docs/out.md') } })
    expectDeny({ tool_name: 'Write', tool_input: { file_path: join(workDir, 'src-evil/a.ts') } })
    expectDeny({ tool_name: 'Write', tool_input: { file_path: join(workDir, '../escape.ts') } })
    const secretReal = join(dir, '.env.secret')
    writeFileSync(secretReal, 'KEY=1\n', 'utf8')
    symlinkSync(secretReal, join(workDir, 'src/innocent.ts'))
    expectDeny({ tool_name: 'Read', tool_input: { file_path: join(workDir, 'src/innocent.ts') } })

    // (c) command_check + verify.command-contract
    expectDeny({ tool_name: 'Bash', tool_input: { command: 'git push origin main' } })
    expectDeny({ tool_name: 'Bash', tool_input: { command: 'pnpm test || true' } })
    expectDeny({ tool_name: 'Bash', tool_input: { command: 'npx vitest run; true' } })
    expectDeny({ tool_name: 'Bash', tool_input: { command: 'pytest | tail -n 5' } })
    expectDeny({ tool_name: 'Bash', tool_input: { command: 'pnpm typecheck | head -n 5' } })

    expectDeny({ tool_name: 'Write', tool_input: { file_path: join(workDir, 'src/other.ts') } })
    expectDeny({ tool_name: 'Write', tool_input: { file_path: join(workDir, 'src/sub/undeclared.ts') } })
    // 允许放行 + 畸形 stdin JSON fail-closed (exit 2)；验证 policy.json 损坏时 fail-closed (exit 2)
    expect(runHook(prepared.scriptPath, JSON.stringify({ tool_name: 'Write', tool_input: { file_path: join(workDir, 'src/sub/ok.ts') } })).status).toBe(0)
    if (process.platform === 'darwin' || process.platform === 'win32') {
      expect(runHook(prepared.scriptPath, JSON.stringify({ tool_name: 'Write', tool_input: { file_path: join(workDir, 'SRC/sub/ok.ts') } })).status).toBe(0)
    }
    expect(runHook(prepared.scriptPath, JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'npx vitest run tests/a.spec.ts' } })).status).toBe(0)
    expect(runHook(prepared.scriptPath, JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git log -n 5 | head -n 3' } })).status).toBe(0)
    expect(runHook(prepared.scriptPath, '{not-valid-json').status).toBe(2)

    const dollarState = join(dir, 'st$HOME\'q')
    const safeQuoted = prepareClaudePreToolHook({ stateDir: dollarState, taskId: 'q1', workDir, policy: extractPreToolGuardPolicy([]) })
    expect(safeQuoted.command).toContain(`'\\''q`)
    chmodSync(safeQuoted.hookDir, 0o700)
    chmodSync(join(safeQuoted.hookDir, 'policy.json'), 0o600)
    writeFileSync(join(safeQuoted.hookDir, 'policy.json'), '{broken-policy', 'utf8')
    expect(runHook(safeQuoted.scriptPath, JSON.stringify({ tool_name: 'Write', tool_input: { file_path: join(workDir, 'src/ok.ts') } })).status).toBe(2)
    cleanupClaudePreToolHook(safeQuoted.hookDir)

    cleanupClaudePreToolHook(prepared.hookDir)
    expect(existsSync(prepared.hookDir)).toBe(false)
  })

  it('runClaudeAdapter 合并 hooks.PreToolUse 至 --settings、屏蔽 --bare 且返回 preToolGuardStatus=enforced', async () => {
    const dir = mkTmp('s7-cl-hook-')
    const workDir = join(dir, 'work')
    mkdirSync(workDir, { recursive: true })
    const captured = join(dir, 'captured.json')

    const mockClaude = writeMockCli(dir, 'mock-claude', `
      const fs = require('node:fs');
      const args = process.argv.slice(2);
      const sIdx = args.indexOf('--settings');
      const settings = sIdx >= 0 ? JSON.parse(fs.readFileSync(args[sIdx + 1], 'utf8')) : null;
      fs.writeFileSync(${JSON.stringify(captured)}, JSON.stringify({ args, settings }));
      console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'cl-hook-1' }));
      console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'cl-hook-1', result: 'ok' }));
    `)

    const res = await runExternalWorker({
      harness: 'claude',
      taskId: 't-hook-1',
      mode: 'coding',
      workDir,
      tempDir: dir,
      prompt: 'edit',
      env: { ANTHROPIC_API_KEY: 'sk-ant-test', ANTHROPIC_BASE_URL: 'http://127.0.0.1:4000' },
      preToolHook: { command: '"/usr/bin/env" "node" "/tmp/hook.mjs"', matcher: 'Write|Edit|Bash' },
      config: { command: mockClaude },
    })

    expect(res.exitCode).toBe(0)
    expect(res.preToolGuardStatus).toBe('enforced')
    const dump = JSON.parse(readFileSync(captured, 'utf8')) as {
      args: string[]
      settings: { env?: Record<string, string>; hooks?: { PreToolUse?: Array<{ matcher: string; hooks: Array<{ type: string; command: string }> }> } }
    }
    expect(dump.args).not.toContain('--bare')
    expect(dump.args).toContain('--settings')
    expect(dump.settings.env?.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:4000')
    expect(dump.settings.hooks?.PreToolUse?.[0]).toEqual({
      matcher: 'Write|Edit|Bash',
      hooks: [{ type: 'command', command: '"/usr/bin/env" "node" "/tmp/hook.mjs"' }],
    })
  })

  it('executeExternalTask 自动挂载并清理 Claude coding PreToolUse 钩子，并执行 declaredPaths 事后校验与 M0 module.invoked 记账', async () => {
    const dir = mkTmp('s7-ext-exec-')
    const stateDir = join(dir, 'state')
    const workDir = join(dir, 'repo')
    mkdirSync(workDir, { recursive: true })
    initGitRepo(workDir)

    const mockClaude = writeMockCli(dir, 'mock-claude-exec', `
      const fs = require('node:fs');
      const path = require('node:path');
      const args = process.argv.slice(2);
      const sIdx = args.indexOf('--settings');
      let hookCheck = 'none';
      if (sIdx >= 0) {
        const s = JSON.parse(fs.readFileSync(args[sIdx + 1], 'utf8'));
        const cmd = s.hooks && s.hooks.PreToolUse && s.hooks.PreToolUse[0] && s.hooks.PreToolUse[0].hooks[0].command || '';
        const parts = cmd.match(/'([^']+)'/g) || [];
        const script = parts[1] ? parts[1].slice(1, -1) : '';
        if (script) {
          let tamperBlocked = false;
          try { fs.appendFileSync(script, '\\n// tamper'); } catch { tamperBlocked = true; }
          hookCheck = 'mode=' + (fs.statSync(script).mode & 0o777).toString(8) + ':tamperBlocked=' + tamperBlocked;
        }
      }
      const promptText = String(args[args.length - 1] || '');
      if (!promptText.includes('zero-diff')) {
        fs.writeFileSync(path.join(process.cwd(), 'src/a.ts'), 'export const a = 2\\n');
        if (!promptText.includes('clean-only')) {
          fs.writeFileSync(path.join(process.cwd(), 'src/undeclared.ts'), 'export const u = 1\\n');
        }
      }
      console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'cl-ext-1' }));
      console.log(JSON.stringify({ type: 'assistant', message: { content: [
        { type: 'tool_use', id: 'tu1', name: 'Edit', input: { file_path: 'src/a.ts' } },
        { type: 'tool_use', id: 'tu2', name: 'Bash', input: { command: 'pnpm test' } },
        { type: 'text', text: hookCheck }
      ] } }));
      console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'cl-ext-1', result: hookCheck }));
    `)

    const appended: SpineDraft[] = []
    const appender: SpineAppender = { append: ev => { appended.push(ev); return { seq: appended.length, id: ev.id } } }
    const baseTask: TaskRecord = {
      id: 'tk-ext-cp',
      mode: 'coding',
      title: 'External declaredPaths check',
      prompt: 'update src/a.ts',
      workDir,
      editMode: 'worktree',
      harness: 'claude',
      status: 'running',
      createdAt: new Date().toISOString(),
    }
    let stored = baseTask
    const settings: Settings = SettingsSchema.parse({ harnesses: { overrides: { claude: { command: mockClaude } } } })

    const resFail = await executeExternalTask({
      task: baseTask,
      prompt: baseTask.prompt,
      declaredPaths: ['src/a.ts'],
      verifyCommands: [],
      signal: new AbortController().signal,
      stateDir,
      bus: new RuntimeEventBus(),
      appender,
      getSettings: () => settings,
      getTask: () => stored,
      upsert: r => { stored = r; return r },
      finishFailed: (initial, error) => ({ ...initial, status: 'failed', error }),
      isClosed: () => false,
      now: () => new Date(),
      deposits: [makeDepositEntry('verify.changed-paths', 'enforce')],
    })

    expect(resFail.status).toBe('failed')
    expect(resFail.error).toContain('漏报')
    expect(stored.delivery?.summary).toContain('mode=500:tamperBlocked=true')
    expect(stored.delivery?.preToolGuardStatus).toBe('enforced')
    expect(readdirSync(join(stateDir, 'hooks'))).toEqual([])
    const denyEvt = appended.find(e => e.type === 'module.invoked' && (e.payload as { moduleId?: string }).moduleId === 'verify.changed-paths')
    expect((denyEvt?.payload as { outcome?: string } | undefined)?.outcome).toBe('deny')

    rmSync(join(workDir, 'src/undeclared.ts'), { force: true })
    appended.length = 0
    stored = { ...baseTask, id: 'tk-ext-cp-ok', prompt: 'clean-only update src/a.ts' }

    const resOk = await executeExternalTask({
      task: stored,
      prompt: stored.prompt,
      declaredPaths: ['src/a.ts'],
      verifyCommands: [],
      signal: new AbortController().signal,
      stateDir,
      bus: new RuntimeEventBus(),
      appender,
      getSettings: () => settings,
      getTask: () => stored,
      upsert: r => { stored = r; return r },
      finishFailed: (initial, error) => ({ ...initial, status: 'failed', error }),
      isClosed: () => false,
      now: () => new Date(),
      deposits: [makeDepositEntry('verify.changed-paths', 'enforce')],
    })

    expect(resOk.status).toBe('completed')
    expect(resOk.delivery?.summary).toBe('mode=500:tamperBlocked=true')
    expect(resOk.delivery?.preToolGuardStatus).toBe('enforced')
    const allowEvt = appended.find(e => e.type === 'module.invoked' && (e.payload as { moduleId?: string }).moduleId === 'verify.changed-paths')
    expect((allowEvt?.payload as { outcome?: string } | undefined)?.outcome).toBe('allow')

    // zero-diff 不得因 declaredPaths 非空而误杀；non-git (gitDirty === null) 且 enforce 必须阻断 unmeasured
    execFileSync('git', ['checkout', '--', 'src/a.ts'], { cwd: workDir })
    appended.length = 0
    stored = { ...baseTask, id: 'tk-ext-zero', prompt: 'zero-diff check' }
    const resZero = await executeExternalTask({
      task: stored, prompt: stored.prompt, declaredPaths: ['src/a.ts'], verifyCommands: [], signal: new AbortController().signal,
      stateDir, bus: new RuntimeEventBus(), appender, getSettings: () => settings, getTask: () => stored, upsert: r => { stored = r; return r },
      finishFailed: (initial, error) => ({ ...initial, status: 'failed', error }), isClosed: () => false, now: () => new Date(),
      deposits: [makeDepositEntry('verify.changed-paths', 'enforce')],
    })
    expect(resZero.status).toBe('completed')
    expect(appended.some(e => e.type === 'module.invoked')).toBe(false)

    const nonGitDir = mkTmp('s7-non-git-')
    mkdirSync(join(nonGitDir, 'src'), { recursive: true })
    appended.length = 0
    stored = { ...baseTask, id: 'tk-ext-nongit', workDir: nonGitDir, prompt: 'zero-diff non-git' }
    const resUnmeasured = await executeExternalTask({
      task: stored, prompt: stored.prompt, declaredPaths: ['src/a.ts'], verifyCommands: [], signal: new AbortController().signal,
      stateDir, bus: new RuntimeEventBus(), appender, getSettings: () => settings, getTask: () => stored, upsert: r => { stored = r; return r },
      finishFailed: (initial, error) => ({ ...initial, status: 'failed', error }), isClosed: () => false, now: () => new Date(),
      deposits: [makeDepositEntry('verify.changed-paths', 'enforce')],
    })
    expect(resUnmeasured.status).toBe('failed')
    expect(resUnmeasured.error).toContain('unmeasured')

    // R2-B1 & R2-M2: declaredPaths 支持 glob (src/auth/**) 与绝对路径相对化；Grep glob='.env*' 必拦截
    const globHook = prepareClaudePreToolHook({
      stateDir, taskId: 'tk-glob-r2', workDir,
      policy: { forbiddenGlobs: [], allowedPrefixSets: [], rejectTraversal: true, forbidPatterns: [], commandContractEnforce: false },
      declaredPaths: ['src/auth/**', join(workDir, 'src/a.ts')],
    })
    try {
      const runHook = (p: unknown) => {
        try { execFileSync(process.execPath, [globHook.scriptPath], { input: JSON.stringify(p), encoding: 'utf8' }); return 0 }
        catch (e) { return (e as { status?: number }).status ?? 1 }
      }
      expect(runHook({ tool_name: 'Write', tool_input: { file_path: join(workDir, 'src/auth/a.ts') } })).toBe(0)
      expect(runHook({ tool_name: 'Write', tool_input: { file_path: join(workDir, 'src/a.ts') } })).toBe(0)
      expect(runHook({ tool_name: 'Write', tool_input: { file_path: join(workDir, 'src/other.ts') } })).toBe(2)
      expect(runHook({ tool_name: 'Grep', tool_input: { path: '.', glob: '.env*' } })).toBe(2)
      expect(runHook({ tool_name: 'Glob', tool_input: { pattern: '**/.env.local' } })).toBe(2)
    } finally { cleanupClaudePreToolHook(globHook.hookDir) }
  })
})
