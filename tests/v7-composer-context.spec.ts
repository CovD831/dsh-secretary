// @vitest-environment jsdom
import { execFileSync } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildCodexUserInput } from '../src/runtime/direct-threads/codex-rpc.ts'
import { AttachmentStore, formatTextAttachmentsExcerpt } from '../src/runtime/workspace-files.ts'
import { createBackendApp, type BackendApp } from '../src/server/app.ts'
import { normalizeAndValidateWorkspaces } from '../src/server/workspace-helper.ts'

const req = createRequire(join(process.cwd(), 'app', 'package.json'))
const React = req('react') as { createElement: (...a: unknown[]) => unknown; act: (fn: () => void | Promise<void>) => Promise<void> }
const ReactDOMClient = req('react-dom/client') as { createRoot: (el: Element) => { render: (n: unknown) => void; unmount: () => void } }
const loadMod = <T = Record<string, unknown>>(rel: string): Promise<T> => import(/* @vite-ignore */ join(process.cwd(), rel)) as Promise<T>

const temps: string[] = []
const servers: Server[] = []
const apps: BackendApp[] = []
const cleanups: Array<() => void> = []

afterEach(async () => {
  while (cleanups.length) { try { cleanups.pop()!() } catch { /* ignore */ } }
  while (apps.length) await apps.pop()!.close()
  while (servers.length) await new Promise<void>(r => { const s = servers.pop()!; s.closeAllConnections?.(); s.close(() => r()) })
  while (temps.length) { try { rmSync(temps.pop()!, { recursive: true, force: true }) } catch { /* ignore */ } }
})

const mkTmp = (p: string) => { const d = realpathSync(mkdtempSync(join(tmpdir(), p))); temps.push(d); return d }

function initRepo(dir: string): void {
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 't@e.com'], { cwd: dir })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir })
  writeFileSync(join(dir, 'README.md'), 'hi\n')
  execFileSync('git', ['add', '-A'], { cwd: dir })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir })
}

function startMockProvider(): Promise<{ port: number; seenPayloads: Array<{ messages?: Array<{ role?: string; content?: unknown }> }> }> {
  const seenPayloads: Array<{ messages?: Array<{ role?: string; content?: unknown }> }> = []
  return new Promise(resolve => {
    const srv = createServer((rq, res) => {
      let raw = ''
      rq.on('data', c => { raw += c })
      rq.on('end', () => {
        const body = JSON.parse(raw || '{}') as { model?: string; stream?: boolean; max_tokens?: number; messages?: Array<{ role?: string; content?: unknown }> }
        seenPayloads.push(body)
        if (body.stream === false || body.max_tokens === 1) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ id: 'p', choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] }))
          return
        }
        const send = (chunks: unknown[]) => {
          res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
          for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`)
          res.write('data: [DONE]\n\n'); res.end()
        }
        const text = (id: string, msg: string) => [
          { id, object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta: { role: 'assistant', content: msg }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
        ]
        const tool = (id: string, callId: string, name: string, args: unknown) => [
          { id, object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: callId, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
        ]
        const msgs = body.messages ?? []
        const last = msgs.at(-1)
        const allStr = JSON.stringify(msgs)
        if (allStr.includes('DISPATCH_PINNED') && last?.role !== 'tool' && !msgs.some(m => m.role === 'tool')) {
          return send(tool('t1', 'c_disp', 'thread_dispatch', { title: 'pinned-check', prompt: '快速查看一下即可' }))
        }
        if (last?.role === 'tool') return send(text('t2', '已安排指定工作区处理。'))
        send(text('r1', '收到附带上下文的消息。'))
      })
    })
    servers.push(srv)
    srv.listen(0, '127.0.0.1', () => resolve({ port: (srv.address() as { port: number }).port, seenPayloads }))
  })
}

describe('v7 composer context (device + workspace/quick-add + attachments + @files)', () => {
  it('AttachmentStore validates safe text & images, blocks .env/NUL/svg, and Codex excludes text from localImage', () => {
    const stateDir = mkTmp('v7-att-')
    const store = new AttachmentStore(stateDir)
    const png1x1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
    const docB64 = Buffer.from('API_KEY=sk-1234567890abcdefghij\nhello markdown\n', 'utf8').toString('base64')

    const img = store.saveBase64({ name: 'shot.png', mimeType: 'image/png', dataBase64: png1x1 })
    const doc = store.saveBase64({ name: 'notes.md', mimeType: 'text/plain', dataBase64: docB64 })
    expect(doc.path.endsWith('.txt')).toBe(true)
    expect(doc.mimeType).toBe('text/plain; charset=utf-8')
    expect(store.readBytes(doc.id)?.mimeType).toBe('text/plain; charset=utf-8')

    const excerpt = formatTextAttachmentsExcerpt([img, doc])
    expect(excerpt).toContain('notes.md')
    expect(excerpt).toContain('hello markdown')
    expect(excerpt).not.toContain('sk-1234567890abcdefghij')

    const codexItems = buildCodexUserInput({ prompt: 'review', attachments: [img, doc] })
    const localImages = codexItems.filter(i => i.type === 'localImage')
    expect(localImages).toHaveLength(1)
    expect(localImages[0]!.path).toBe(img.path)
    expect(String(codexItems[0]!.text)).toContain('notes.md')

    expect(() => store.saveBase64({ name: '.env.local', mimeType: 'text/plain', dataBase64: docB64 })).toThrow(/敏感凭据/)
    expect(() => store.saveBase64({ name: 'id_rsa', mimeType: 'text/plain', dataBase64: docB64 })).toThrow(/敏感凭据/)
    expect(() => store.saveBase64({ name: 'bad.svg', mimeType: 'image/svg+xml', dataBase64: png1x1 })).toThrow()
    const binB64 = Buffer.from([0x41, 0x00, 0x42]).toString('base64')
    expect(() => store.saveBase64({ name: 'bin.txt', mimeType: 'text/plain', dataBase64: binB64 })).toThrow(/二进制/)
  })

  it('normalizeAndValidateWorkspaces resolves editMode:auto to worktree for Git repo and in-place for plain folder', async () => {
    const gitDir = mkTmp('v7-ws-git-')
    const plainDir = mkTmp('v7-ws-plain-')
    initRepo(gitDir)

    const list = await normalizeAndValidateWorkspaces([
      { id: 'repo-one', repository: gitDir, baseBranch: '', editMode: 'auto' },
      { id: 'plain-one', repository: plainDir, baseBranch: '', editMode: 'auto' },
    ])
    expect(list[0]).toMatchObject({ id: 'repo-one', editMode: 'worktree', baseBranch: 'main' })
    expect(list[1]).toMatchObject({ id: 'plain-one', editMode: 'in-place', baseBranch: 'main' })
  })

  it('POST /api/chat wires workspaceId, files, attachments cleanly, preserves zero-exec secretary, and inherits pinned workspace', async () => {
    const stateDir = mkTmp('v7-chat-state-')
    const wsA = mkTmp('v7-ws-a-')
    const wsB = mkTmp('v7-ws-b-')
    mkdirSync(join(wsB, 'docs'), { recursive: true })
    writeFileSync(join(wsB, 'docs', 'spec.md'), '# spec\n')

    const mock = await startMockProvider()
    const app = await createBackendApp({
      stateDir, includeBuiltinDeposits: false,
      initialSettings: {
        workspaces: [
          { id: 'ws-alpha', repository: wsA, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'in-place', cowPaths: [], verifyCommands: [] },
          { id: 'ws-beta', repository: wsB, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'in-place', cowPaths: [], verifyCommands: [] },
        ],
      },
    })
    apps.push(app)
    await app.host.providers.upsertProvider({ id: 'mock', name: 'Mock', api: 'openai-completions', baseUrl: `http://127.0.0.1:${mock.port}/v1`, apiKey: 'k', models: [{ id: 'mock-m', name: 'M', input: ['text', 'image'] }] })
    app.host.updateSettings({ models: { secretary: { provider: 'mock', model: 'mock-m', thinkingLevel: 'off' }, codingWorker: { provider: 'mock', model: 'mock-m', thinkingLevel: 'off' } } })
    const port = await app.start(0)
    const base = `http://127.0.0.1:${port}`

    const png1x1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
    const upImg = await (await fetch(`${base}/api/attachments`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'ui.png', mimeType: 'image/png', dataBase64: png1x1 }) })).json() as { attachment: { id: string; url: string } }
    const upDoc = await (await fetch(`${base}/api/attachments`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'note.md', mimeType: 'text/plain', dataBase64: Buffer.from('# Note\nsecret=sk-abcdef1234567890abcd\n').toString('base64') }) })).json() as { attachment: { id: string; url: string } }

    const attRes = await fetch(`${base}${upDoc.attachment.url}`)
    expect(attRes.status).toBe(200)
    expect(attRes.headers.get('content-type')).toBe('text/plain; charset=utf-8')
    expect(attRes.headers.get('content-disposition')).toBe('attachment')
    expect(attRes.headers.get('x-content-type-options')).toBe('nosniff')
    expect(attRes.headers.get('content-security-policy')).toContain("default-src 'none'")

    const badWs = await fetch(`${base}/api/chat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'hello', workspaceId: 'missing-ws' }) })
    expect(badWs.status).toBe(400)

    const chatRes = await fetch(`${base}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '看看这个文档和图', workspaceId: 'ws-beta', files: ['docs/spec.md'], attachmentIds: [upImg.attachment.id, upDoc.attachment.id] }),
    })
    expect(chatRes.status).toBe(200)
    const chatJson = await chatRes.json() as { bossEntry: { text: string; meta?: { workspaceId?: string; files?: string[]; attachments?: Array<{ id: string }> } } }
    expect(chatJson.bossEntry.text).toBe('看看这个文档和图')
    expect(chatJson.bossEntry.meta?.workspaceId).toBe('ws-beta')
    expect(chatJson.bossEntry.meta?.files).toEqual(['docs/spec.md'])
    expect(chatJson.bossEntry.meta?.attachments).toHaveLength(2)

    const firstReqStr = JSON.stringify(mock.seenPayloads.at(-1)?.messages ?? [])
    expect(firstReqStr).toContain('[老板本轮指定工作区：ws-beta')
    expect(firstReqStr).toContain('docs/spec.md')
    expect(firstReqStr).toContain('note.md')
    expect(firstReqStr).toContain('image_url')
    expect(firstReqStr).not.toContain('sk-abcdef1234567890abcd')

    // Secretary stays physically zero-execution
    const tools = app.host.getSecretaryActiveTools()
    for (const forbidden of ['bash', 'read', 'edit', 'write']) expect(tools).not.toContain(forbidden)

    // Pinned workspace inheritance when model omits workspace in thread_dispatch
    const dispRes = await fetch(`${base}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'DISPATCH_PINNED 请派工位看看', workspaceId: 'ws-beta' }),
    })
    expect(dispRes.status).toBe(200)
    await new Promise(r => setTimeout(r, 150))
    const threads = app.threads.list()
    expect(threads.some(t => t.workspaceId === 'ws-beta' && t.title === 'pinned-check')).toBe(true)
    expect(app.host.getPinnedWorkspaceId()).toBeUndefined()
  })

  it('RichComposer renders device, workspace/quick-add, attach & @ buttons in secretary mode and supports manual add', async () => {
    const { RichComposer } = await loadMod<{ RichComposer: (p: Record<string, unknown>) => unknown }>('app/src/components/composer/RichComposer.tsx')
    const onSelectWorkspace = vi.fn()
    const onAddWorkspaceFolder = vi.fn(async (inp: { path: string }) => ({ workspace: { id: 'new-dir', repository: inp.path, baseBranch: 'main', editMode: 'in-place' as const }, existed: false }))
    const composerContext = {
      fleetLabel: '本机', activeFleetKey: '__local__', isLoopback: true, conn: 'open' as const,
      fleetEntries: [], relayNodes: [],
      workspaces: [{ id: 'demo', repository: '/tmp/demo', baseBranch: 'main', editMode: 'worktree' as const }],
      selectedWorkspaceId: undefined, onSelectWorkspace, onSelectFleetKey: vi.fn(), onSelectRelayNode: vi.fn(),
      onOpenFleet: vi.fn(), onOpenMobilePair: vi.fn(), onAddWorkspaceFolder, onToast: vi.fn(),
    }

    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = ReactDOMClient.createRoot(host)
    cleanups.push(() => { root.unmount(); host.remove() })

    await React.act(async () => {
      root.render(React.createElement(RichComposer, {
        mode: 'secretary', harnessLabel: '总秘', busy: false, canSteer: true, queuedMessages: [], pendingRulings: [],
        draftValue: '', composerContext, onDraftChange: vi.fn(), onSend: vi.fn(async () => undefined),
        onAbort: vi.fn(async () => undefined), onSlashAction: vi.fn(async () => false),
        onHashSwitch: vi.fn(async () => undefined), onResolveRuling: vi.fn(async () => undefined),
      }))
    })

    expect(host.querySelector('[data-testid="composer-device-btn"]')?.textContent).toContain('本机')
    expect(host.querySelector('[data-testid="composer-workspace-btn"]')?.textContent).toContain('自动匹配')
    expect(host.querySelector('[data-testid="composer-attach-btn"]')).toBeTruthy()
    expect(host.querySelector('[data-testid="composer-at-btn"]')).toBeTruthy()
    expect(host.querySelector('.composer-harness-btn')).toBeNull()

    await React.act(async () => {
      (host.querySelector('[data-testid="composer-workspace-btn"]') as HTMLButtonElement).click()
    })
    expect(host.querySelector('[data-testid="composer-add-folder-btn"]')).toBeTruthy()
    expect(host.querySelector('[data-testid="composer-ws-option-demo"]')).toBeTruthy()

    await React.act(async () => {
      const toggleBtn = Array.from(host.querySelectorAll('button')).find(b => b.textContent?.includes('输入路径'))
      toggleBtn?.click()
    })
    const input = host.querySelector('[data-testid="composer-add-folder-input"]') as HTMLInputElement
    expect(input).toBeTruthy()
    await React.act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(input, '/tmp/new-dir')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await React.act(async () => {
      (host.querySelector('[data-testid="composer-add-folder-submit"]') as HTMLButtonElement).click()
    })
    expect(onAddWorkspaceFolder).toHaveBeenCalledWith({ path: '/tmp/new-dir', editMode: 'auto' })
  })

  it('static hygiene: SettingsWorkspacesPanel uses probe.path, all touched/new files <= 300 non-empty lines, <= 15% comments, CSP clean', () => {
    const readRel = (rel: string) => readFileSync(join(process.cwd(), rel), 'utf8')
    const panel = readRel('app/src/components/governance/SettingsWorkspacesPanel.tsx')
    expect(panel).toContain('r.probe')
    expect(panel).not.toContain('if (r.path)')

    const files = [
      'src/runtime/workspace-files.ts', 'src/runtime/secretary-chat-context.ts', 'src/runtime/briefing-prompts.ts',
      'src/runtime/secretary-context.ts', 'src/runtime/secretary-host.ts', 'src/runtime/secretary-tools.ts',
      'src/runtime/direct-threads/secretary-tools.ts', 'src/runtime/direct-threads/pi-driver.ts',
      'src/runtime/direct-threads/claude-driver.ts', 'src/runtime/direct-threads/codex-rpc.ts',
      'src/server/workspace-helper.ts', 'src/server/v4-routes.ts', 'src/server/app.ts', 'src/server/http-server.ts',
      'app/src/App.tsx', 'app/src/components/DesktopSessionStage.tsx', 'app/src/components/composer/RichComposer.tsx',
      'app/src/components/composer/ComposerContextBar.tsx', 'app/src/components/composer/WorkspaceQuickAdd.tsx',
      'app/src/components/composer/types.ts', 'app/src/components/timeline/SecretaryFeed.tsx',
      'app/src/components/timeline/BossEntryChips.tsx', 'app/src/components/mobile/MobileComposer.tsx',
      'app/src/components/mobile/MobileComposerContextSheets.tsx', 'app/src/components/mobile/MobileSessionScreen.tsx',
      'app/src/components/mobile/MobileWorkbenchShell.tsx', 'app/src/hooks/useComposerWorkspace.ts', 'app/src/lib/api.ts',
    ]
    for (const rel of files) {
      const src = readRel(rel)
      const nonEmpty = src.split(/\r?\n/).filter(l => l.trim().length > 0)
      expect(nonEmpty.length, `${rel} non-empty lines`).toBeLessThanOrEqual(300)
      const comments = nonEmpty.filter(l => /^\s*(\/\/|\/\*|\*)/.test(l)).length
      expect(comments / nonEmpty.length, `${rel} comment ratio`).toBeLessThanOrEqual(0.15)
      if (rel.startsWith('app/src/')) {
        const hexCheckSrc = rel === 'app/src/App.tsx' ? src.replace(/.*meta\[name="theme-color"\].*/g, '') : src
        expect(src, `${rel} inline style`).not.toMatch(/style\s*=|style=\{\{|cssText/)
        expect(hexCheckSrc, `${rel} hex color`).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
        expect(src, `${rel} alert/confirm`).not.toMatch(/\bwindow\.(alert|confirm)\s*\(/)
      }
    }
    expect(readRel('app/src/styles/timeline.css')).not.toMatch(/#[0-9a-fA-F]{3,8}\b|transition\s*:\s*all\b/i)
    expect(readRel('app/src/styles/mobile.css')).not.toMatch(/#[0-9a-fA-F]{3,8}\b|transition\s*:\s*all\b/i)
  })
})
