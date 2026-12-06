import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  checkReadonlyToolGuard, collectGitDeliveryPatches, copyCowDependencies, createBackendApp,
  createSandboxedBashOperations, isOsSandboxAvailable, mergeWorktreeTask,
} from '../src/index.ts'

const temps: string[] = []
const servers: Server[] = []
function mkTmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  temps.push(d)
  return d
}

afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise<void>(r => s.close(() => r()))
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('v3 real-world regression fixes', () => {
  it('只读守卫严格拦截工作区外父目录、.env 与 *_ed25519 私钥，放行工作区内正常路径', () => {
    const dir = mkTmp('v3-ro-guard-')
    const wsDir = join(dir, 'project')
    mkdirSync(join(wsDir, 'src'), { recursive: true })

    expect(checkReadonlyToolGuard('ls', { path: '..' }, wsDir)).toContain('禁止访问工作区外路径')
    expect(checkReadonlyToolGuard('read', { path: '../secret.txt' }, wsDir)).toContain('禁止访问工作区外路径')
    expect(checkReadonlyToolGuard('read', { path: '.env' }, wsDir)).toContain('硬红线')
    expect(checkReadonlyToolGuard('read', { path: 'hk_monitor_ed25519' }, wsDir)).toContain('硬红线')
    expect(checkReadonlyToolGuard('ls', { path: '.' }, wsDir)).toBeUndefined()
    expect(checkReadonlyToolGuard('read', { path: 'src/index.ts' }, wsDir)).toBeUndefined()
  })

  it('macOS Seatbelt 任务私有 tempDir 允许 $TMPDIR 写入且仍阻断宿主外部目录逃逸', async () => {
    if (!isOsSandboxAvailable()) return
    const dir = mkTmp('v3-sbx-tmp-')
    const workDir = join(dir, 'work')
    const taskTmp = join(dir, 'task-tmp')
    const outsideProbe = join(dir, 'escaped.txt')
    mkdirSync(workDir, { recursive: true })

    const sb = createSandboxedBashOperations(workDir, { tempDir: taskTmp })
    expect(sb.mode).toBe('macos-seatbelt')

    let outOk = ''
    const okRes = await sb.operations.exec('mkdir -p "$TMPDIR/ssr" && echo ok > "$TMPDIR/ssr/a.txt" && cat "$TMPDIR/ssr/a.txt"', workDir, {
      onData: b => { outOk += b.toString('utf8') },
    })
    expect(okRes.exitCode).toBe(0)
    expect(outOk.trim()).toBe('ok')

    const escRes = await sb.operations.exec(`touch "${outsideProbe}"`, workDir, { onData: () => {} })
    expect(escRes.exitCode).not.toBe(0)
    expect(existsSync(outsideProbe)).toBe(false)
  })

  it('memory_write 支持中文 topicKey 自动安全 slug 写入 m1/m2，且重启后自动清理僵尸任务和过期工具审批', async () => {
    const dir = mkTmp('v3-mem-boot-')
    const stateDir = join(dir, 'state')
    let step = 0
    const srv = createServer((req, res) => {
      let raw = ''
      req.on('data', c => { raw += c })
      req.on('end', () => {
        const body = JSON.parse(raw || '{}') as { model?: string; messages?: Array<{ role?: string; content?: unknown }> }
        const last = (body.messages ?? []).at(-1)
        const lastUser = JSON.stringify((body.messages ?? []).filter(m => m.role === 'user').at(-1)?.content ?? '')
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        const emit = (delta: Record<string, unknown>, finish: string | null = null) => {
          res.write(`data: ${JSON.stringify({ id: 'm', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`)
        }
        const done = () => { res.write('data: [DONE]\n\n'); res.end() }

        if (lastUser.includes('老板已就你的提问卡片作出拍板决定')) {
          emit({ role: 'assistant', content: '收到拍板：立即按方案 A 推进。' })
          emit({}, 'stop'); done(); return
        }
        if (last?.role === 'tool') {
          emit({ role: 'assistant', content: '已记住你的中文偏好。' })
          emit({}, 'stop'); done(); return
        }
        step += 1
        emit({
          role: 'assistant',
          tool_calls: [{
            index: 0, id: `c_${step}`, type: 'function',
            function: {
              name: 'memory_write',
              arguments: JSON.stringify({
                layer: 'm1',
                topicKey: '中文汇报偏好',
                statement: '汇报测试结果时标注耗时毫秒数',
                verbatimQuote: '汇报测试结果必须带毫秒耗时',
              }),
            },
          }],
        })
        emit({}, 'tool_calls'); done()
      })
    })
    servers.push(srv)
    const mockPort = await new Promise<number>(r => srv.listen(0, '127.0.0.1', () => r((srv.address() as { port: number }).port)))

    const app = await createBackendApp({ stateDir })
    await app.start(0)
    const base = app.server.baseUrl()
    const api = async (m: string, p: string, b?: unknown) => {
      const res = await fetch(`${base}${p}`, {
        method: m, headers: b !== undefined ? { 'content-type': 'application/json' } : {},
        ...(b !== undefined ? { body: JSON.stringify(b) } : {}),
      })
      return { status: res.status, body: await res.json() as Record<string, unknown> }
    }

    try {
      await api('PUT', '/api/providers/local', {
        name: 'Local', api: 'openai-completions', baseUrl: `http://127.0.0.1:${mockPort}/v1`, apiKey: 'sk-test-1234',
        models: [{ id: 'sec', name: 'Sec' }],
      })
      await api('PATCH', '/api/settings', { models: { secretary: { provider: 'local', model: 'sec' } } })

      // 1) 中文 topicKey 写入 m1 必须成功且可召回
      const chatRes = await api('POST', '/api/chat', { text: '记住：汇报测试结果必须带毫秒耗时' })
      expect(chatRes.status).toBe(200)
      const recalled = await api('GET', `/api/memory/recall?q=${encodeURIComponent('毫秒耗时')}`)
      expect(String(recalled.body['text'] ?? '')).toContain('耗时毫秒数')

      // 2) 老板拍板 secretary_ask 后自动唤醒秘书跟进回复
      const q = app.host.rulings.enqueueQuestion({
        question: '优先推进哪项？',
        options: [{ id: 'A', label: '方案 A', consequence: '快', recommended: true }],
      })
      await api('POST', `/api/rulings/${q.id}`, { decision: 'approve', selectedOptionId: 'A', note: '立刻做' })
      let feedItems: Array<{ text: string; meta?: { rulingFollowup?: boolean } }> = []
      for (let i = 0; i < 40; i++) {
        feedItems = (await api('GET', '/api/feed')).body['items'] as typeof feedItems
        if (feedItems.some(f => f.meta?.rulingFollowup)) break
        await new Promise(r => setTimeout(r, 50))
      }
      expect(feedItems.some(f => f.meta?.rulingFollowup && f.text.includes('方案 A'))).toBe(true)

      // 3) 模拟进程异常退出留下僵尸 running 任务与 tool_approval 审批，重开后自动修复
      app.host.store.setRaw('v3-tasks', [{
        id: 'tk-zombie', mode: 'coding', title: '僵尸任务', prompt: 'x', workDir: dir,
        editMode: 'in-place', status: 'running', createdAt: new Date().toISOString(),
      }])
      app.host.store.setRaw('v3-rulings', [
        { id: 'rl-zombie-tool', kind: 'tool_approval', status: 'pending', question: '旧审批', createdAt: new Date().toISOString() },
        { id: 'rl-keep-ask', kind: 'secretary_ask', status: 'pending', question: '待答复提问', createdAt: new Date().toISOString() },
      ])
    } finally {
      await app.close()
    }

    const app2 = await createBackendApp({ stateDir })
    try {
      expect(app2.host.tasks.get('tk-zombie')?.status).toBe('cancelled')
      expect(app2.host.rulings.get('rl-zombie-tool')?.status).toBe('cancelled')
      expect(app2.host.rulings.get('rl-keep-ask')?.status).toBe('pending')
    } finally {
      await app2.close()
    }
  }, 15_000)

  it('Worktree 交付兜底 Diff 采集与安全合并回主分支（主仓脏时 409 拒绝，干净时合并并清理 worktree）', async () => {
    const dir = mkTmp('v3-wt-merge-')
    const repoDir = join(dir, 'repo')
    const wtDir = join(dir, 'wt-1')
    mkdirSync(repoDir, { recursive: true })
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir })
    execFileSync('git', ['config', 'user.email', 'test@local'], { cwd: repoDir })
    execFileSync('git', ['config', 'user.name', 'Tester'], { cwd: repoDir })
    writeFileSync(join(repoDir, 'a.txt'), 'v1\n', 'utf8')
    execFileSync('git', ['add', '.'], { cwd: repoDir })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir })
    execFileSync('git', ['worktree', 'add', '-b', 'sec/tk-1', wtDir, 'main'], { cwd: repoDir })

    writeFileSync(join(wtDir, 'a.txt'), 'v2\n', 'utf8')
    writeFileSync(join(wtDir, 'new.txt'), 'created\n', 'utf8')
    const patches = await collectGitDeliveryPatches(wtDir)
    expect(patches.some(p => p.patch.includes('+v2'))).toBe(true)
    expect(patches.some(p => p.path === 'new.txt' && p.patch.includes('+created'))).toBe(true)

    const ws = { id: 'demo', repository: repoDir, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2' as const, editMode: 'worktree' as const }
    const task = { id: 'tk-1', mode: 'coding' as const, title: '改文件', prompt: 'x', workspaceId: 'demo', workDir: wtDir, editMode: 'worktree' as const, branch: 'sec/tk-1', status: 'completed' as const, createdAt: new Date().toISOString() }

    // 主仓有未提交改动时拒绝合并（409）
    writeFileSync(join(repoDir, 'uncommitted.txt'), 'dirty\n', 'utf8')
    await expect(mergeWorktreeTask(task, ws)).rejects.toThrow('主仓库存在未提交改动')
    rmSync(join(repoDir, 'uncommitted.txt'))

    // 主仓干净时合并并自动移除 worktree
    const merged = await mergeWorktreeTask(task, ws)
    expect(merged.ok).toBe(true)
    expect(merged.autoCommitted).toBe(true)
    expect(merged.worktreeRemoved).toBe(true)
    expect(readFileSync(join(repoDir, 'a.txt'), 'utf8')).toBe('v2\n')
    expect(readFileSync(join(repoDir, 'new.txt'), 'utf8')).toBe('created\n')
    expect(existsSync(wtDir)).toBe(false)
  })

  it('copyCowDependencies 保留相对软链、过滤 .env* 并剥离越界软链', async () => {
    const dir = mkTmp('v3-cow-sym-')
    const repoDir = join(dir, 'repo')
    const dstDir = join(dir, 'wt')
    const outsideFile = join(dir, 'outside.txt')
    writeFileSync(outsideFile, 'secret\n', 'utf8')
    mkdirSync(join(repoDir, 'deps', '.store', 'pkg'), { recursive: true })
    mkdirSync(dstDir, { recursive: true })
    writeFileSync(join(repoDir, 'deps', '.store', 'pkg', 'index.js'), 'export default 1\n', 'utf8')
    writeFileSync(join(repoDir, 'deps', '.env'), 'SECRET=1\n', 'utf8')
    symlinkSync('.store/pkg', join(repoDir, 'deps', 'pkg-link'))
    symlinkSync(outsideFile, join(repoDir, 'deps', 'escape-link'))

    const copied = await copyCowDependencies(repoDir, dstDir, ['deps'])
    expect(copied).toEqual(['deps'])
    expect(existsSync(join(dstDir, 'deps', '.env'))).toBe(false)
    expect(existsSync(join(dstDir, 'deps', 'escape-link'))).toBe(false)
    expect(lstatSync(join(dstDir, 'deps', 'pkg-link')).isSymbolicLink()).toBe(true)
    expect(readlinkSync(join(dstDir, 'deps', 'pkg-link'))).toBe('.store/pkg')
  })
})
