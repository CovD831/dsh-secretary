// @vitest-environment jsdom
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { inspectLocalHarnessAuth, inspectLocalHarnessConfig } from '../src/runtime/cli-adapters/local-config.ts'
import { clearHarnessProbeCache, probeHarnesses } from '../src/runtime/cli-adapters/registry.ts'
import { createBackendApp, type BackendApp } from '../src/server/app.ts'
import type { AppSettings, HarnessProbe, ProviderSummary, ThreadRecord } from '../app/src/types.ts'

const req = createRequire(join(process.cwd(), 'app', 'package.json'))
const React = req('react') as { createElement: (...a: unknown[]) => unknown; act: (fn: () => void | Promise<void>) => Promise<void> }
const ReactDOMClient = req('react-dom/client') as { createRoot: (el: Element) => { render: (n: unknown) => void; unmount: () => void } }
const loadMod = <T = Record<string, unknown>>(rel: string): Promise<T> => import(/* @vite-ignore */ join(process.cwd(), rel)) as Promise<T>

const temps: string[] = []
const servers: Server[] = []
const apps: BackendApp[] = []
const cleanups: Array<() => void | Promise<void>> = []
const mkTmp = (p: string) => { const d = mkdtempSync(join(tmpdir(), p)); temps.push(d); return d }

function writeExe(dir: string, name: string, body: string): string {
  const p = join(dir, name)
  writeFileSync(p, `#!${process.execPath}\n${body}\n`, { mode: 0o755 })
  chmodSync(p, 0o755)
  return p
}

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  clearHarnessProbeCache()
})

afterEach(async () => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  clearHarnessProbeCache()
  while (cleanups.length) await cleanups.pop()!()
  while (apps.length) await apps.pop()!.close()
  while (servers.length) await new Promise<void>(r => { const s = servers.pop()!; s.closeAllConnections?.(); s.close(() => r()) })
  while (temps.length) { try { rmSync(temps.pop()!, { recursive: true, force: true }) } catch { /* ignore */ } }
})

async function mountEl(el: unknown) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = ReactDOMClient.createRoot(host)
  await React.act(async () => { root.render(el) })
  cleanups.push(async () => { await React.act(async () => { root.unmount() }); host.remove() })
  return { host }
}

describe('v7.9.6 harness UX: readiness, handshake probe, settings & composer switcher', () => {
  it('inspects native auth metadata and computes 3-state readiness in probeHarnesses', async () => {
    const home = mkTmp('hux-home-')
    const bin = mkTmp('hux-bin-')
    mkdirSync(join(home, '.minimax', 'auth', 'prod'), { recursive: true })
    writeFileSync(join(home, '.minimax', 'config.yaml'), 'model: MiniMax-M2.5\n')
    const okCli = join(bin, 'ok-cli')
    writeFileSync(okCli, '#!/bin/sh\necho 1.2.3\n', { mode: 0o755 })
    chmodSync(okCli, 0o755)

    const mcodeCfg = inspectLocalHarnessConfig('mcode', home)
    expect(mcodeCfg?.model).toBe('MiniMax-M2.5')
    expect(inspectLocalHarnessAuth('mcode', home, mcodeCfg).hasNativeAuth).toBe(true)
    expect(inspectLocalHarnessAuth('codex', home).hasNativeAuth).toBe(false)

    const readyList = await probeHarnesses({
      mcode: { command: okCli },
      claude: { command: okCli },
      codex: { command: join(bin, 'missing-codex') },
      gemini: { enabled: false },
      omp: { enabled: false },
      opencode: { enabled: false },
      agy: { enabled: false },
      dsh: { enabled: false },
    }, { homeDir: home, hasProviders: false, forceRefresh: true })

    const byId = Object.fromEntries(readyList.map(r => [r.id, r]))
    expect(byId.pi?.readiness).toBe('needs_auth')
    expect(byId.mcode?.readiness).toBe('ready')
    expect(byId.mcode?.authSource).toBe('native')
    expect(byId.claude?.readiness).toBe('needs_auth')
    expect(byId.codex?.readiness).toBe('uninstalled')
    expect(byId.codex?.installHint).toContain('codex')
    expect(byId.gemini?.readiness).toBe('disabled')

    const byokList = await probeHarnesses({
      claude: { command: okCli, providerId: 'custom-p', model: 'sonnet-x' },
      mcode: { enabled: false }, codex: { enabled: false }, gemini: { enabled: false },
      omp: { enabled: false }, opencode: { enabled: false }, agy: { enabled: false }, dsh: { enabled: false },
    }, { homeDir: home, hasProviders: true, forceRefresh: true })
    expect(byokList.find(h => h.id === 'pi')?.readiness).toBe('ready')
    expect(byokList.find(h => h.id === 'claude')?.readiness).toBe('ready')
    expect(byokList.find(h => h.id === 'claude')?.authSource).toBe('byok')
  })

  it('POST /api/harnesses/:id/test performs real ACP/Codex initialize handshakes and reports unreachable endpoints honestly', async () => {
    const stateDir = mkTmp('hux-state-')
    const repoDir = mkTmp('hux-repo-')
    const bin = mkTmp('hux-cli-')
    const mockAcp = writeExe(bin, 'mock-acp-probe', `
      if (process.argv.includes('--version')) { console.log('0.8.9'); process.exit(0); }
      const rl = require('node:readline').createInterface({ input: process.stdin });
      rl.on('line', line => {
        const m = JSON.parse(line);
        if (m.method === 'initialize') {
          console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true }, promptCapabilities: { image: true } } } }));
        }
      });
    `)
    const mockCodex = writeExe(bin, 'mock-codex-probe', `
      if (process.argv.includes('--version')) { console.log('codex-cli 0.177.4'); process.exit(0); }
      const rl = require('node:readline').createInterface({ input: process.stdin });
      rl.on('line', line => {
        const m = JSON.parse(line);
        if (m.method === 'initialize') {
          console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { userAgent: 'mock-codex/0.1' } }));
        }
      });
    `)
    const mockClaude = writeExe(bin, 'mock-claude-probe', `if (process.argv.includes('--version')) console.log('2.1.0');`)

    // Ephemeral online and closed servers for deterministic reachability tests
    const onlineSrv = createServer((_, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [] }))
    })
    servers.push(onlineSrv)
    await new Promise<void>(r => onlineSrv.listen(0, '127.0.0.1', r))
    const onlinePort = (onlineSrv.address() as { port: number }).port

    const closedSrv = createServer((_, res) => res.end())
    await new Promise<void>(r => closedSrv.listen(0, '127.0.0.1', r))
    const closedPort = (closedSrv.address() as { port: number }).port
    await new Promise<void>(r => closedSrv.close(() => r()))

    const app = await createBackendApp({
      stateDir, includeBuiltinDeposits: false,
      initialSettings: {
        workspaces: [{ id: 'ws-h', repository: repoDir, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'in-place', cowPaths: [], verifyCommands: [] }],
        harnesses: { overrides: { mcode: { command: mockAcp }, codex: { command: mockCodex }, claude: { command: mockClaude } } },
      },
    })
    apps.push(app)
    const port = await app.start(0)
    const postJson = (path: string, body: unknown = {}) =>
      fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })

    const piEmptyRes = await postJson('/api/harnesses/pi/test').then(r => r.json()) as { ok: boolean; status: string }
    expect(piEmptyRes.ok).toBe(false)
    expect(piEmptyRes.status).toBe('needs_auth')

    app.host.providers.upsertProvider({
      id: 'offline-gw', name: 'offline-gw', api: 'anthropic-messages', baseUrl: `http://127.0.0.1:${closedPort}`, apiKey: 'sk-dummy',
      models: [{ id: 'claude-x', name: 'claude-x' }],
    })
    app.host.providers.upsertProvider({
      id: 'online-gw', name: 'online-gw', api: 'openai-completions', baseUrl: `http://127.0.0.1:${onlinePort}/v1`, apiKey: 'sk-online',
      models: [{ id: 'mcode-x', name: 'mcode-x' }],
    })

    const piRes = await postJson('/api/harnesses/pi/test').then(r => r.json()) as { ok: boolean; status: string }
    expect(piRes.ok).toBe(false)
    expect(piRes.status).toBe('unreachable')

    const mcodeRes = await postJson('/api/harnesses/mcode/test', { override: { command: mockAcp, providerId: 'online-gw' } }).then(r => r.json()) as { ok: boolean; status: string; summary: string }
    expect(mcodeRes.ok).toBe(false)
    expect(mcodeRes.status).toBe('error')
    expect(mcodeRes.summary).toContain('mcode')

    const ompRes = await postJson('/api/harnesses/omp/test', { override: { command: mockAcp, providerId: 'online-gw' } }).then(r => r.json()) as { ok: boolean; status: string; summary: string }
    expect(ompRes.ok).toBe(true)
    expect(ompRes.status).toBe('ok')
    expect(ompRes.summary).toContain('暖会话')

    const codexRes = await postJson('/api/harnesses/codex/test', { override: { command: mockCodex, providerId: 'online-gw' } }).then(r => r.json()) as { ok: boolean; status: string; version?: string }
    expect(codexRes.ok).toBe(true)
    expect(codexRes.status).toBe('ok')
    expect(codexRes.version).toBe('codex-cli 0.177.4')

    const clRes = await postJson('/api/harnesses/claude/test', { override: { command: mockClaude, providerId: 'offline-gw' } }).then(r => r.json()) as { ok: boolean; status: string }
    expect(clRes.ok).toBe(false)
    expect(clRes.status).toBe('unreachable')

    const badRes = await postJson('/api/harnesses/nope/test')
    expect(badRes.status).toBe(400)
  })

  it('SettingsTab groups 3 harness states, runs inline test/override, and RichComposer switches harness/model/effort', async () => {
    const calls: Array<{ url: string; method: string; body?: string }> = []
    vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
      const url = String(input), method = init?.method ?? 'GET', body = typeof init?.body === 'string' ? init.body : undefined
      calls.push({ url, method, body })
      if (url.endsWith('/api/harnesses/mcode/test')) {
        return new Response(JSON.stringify({ ok: true, harness: 'mcode', status: 'ok', protocol: 'acp', latencyMs: 42, authSource: 'native', summary: 'ACP 握手通过（暖会话）' }), { status: 200 })
      }
      if (url.includes('/api/harnesses')) {
        return new Response(JSON.stringify({ items: [] }), { status: 200 })
      }
      if (url.includes('/handoff')) {
        return new Response(JSON.stringify({ thread: { id: 'th-1', harness: 'codex', title: 'T', editMode: 'worktree', workDir: '/tmp/r', status: 'idle', canSteer: true, createdAt: '', updatedAt: '' } }), { status: 200 })
      }
      if (url.includes('/api/threads/')) {
        const parsed = body ? JSON.parse(body) : {}
        return new Response(JSON.stringify({ thread: { id: 'th-1', harness: parsed.harness ?? 'mcode', provider: parsed.provider || undefined, model: parsed.model || undefined, effort: parsed.effort || undefined, title: 'T', editMode: 'worktree', workDir: '/tmp/r', status: 'idle', canSteer: false, createdAt: '', updatedAt: '' } }), { status: 200 })
      }
      return new Response(JSON.stringify({}), { status: 200 })
    }))

    const { SettingsTab } = await loadMod<{ SettingsTab: (p: Record<string, unknown>) => unknown }>('app/src/components/governance/SettingsTab.tsx')
    const { RichComposer } = await loadMod<{ RichComposer: (p: Record<string, unknown>) => unknown }>('app/src/components/composer/RichComposer.tsx')
    const harnesses: HarnessProbe[] = [
      { id: 'pi', label: 'Pi', available: true, readiness: 'ready', authSource: 'byok', authHint: '跟随全局模型' },
      { id: 'mcode', label: 'MiniMax Code', available: true, version: '0.8.9', readiness: 'ready', authSource: 'native', authHint: '原生 mcode login', detectedConfig: { model: 'MiniMax-M2.5', availableModels: ['MiniMax-M2.5'] } },
      { id: 'codex', label: 'Codex CLI', available: true, version: '0.177.4', readiness: 'needs_auth', authSource: 'none', authHint: '请运行 codex login' },
      { id: 'omp', label: 'OMP', available: false, readiness: 'uninstalled', authSource: 'none', installHint: 'npm i -g @oh-my-pi/pi-coding-agent' },
    ]
    const providers: ProviderSummary[] = [{ id: 'pinhaozhan', name: 'Pinhaozhan', api: 'openai-responses', baseUrl: 'https://example.com/v1', keyConfigured: true, models: [{ id: 'gpt-6-astra', name: 'gpt-6-astra' }] }]
    const settings: AppSettings = { workspaces: [{ id: 'ws-1', repository: '/tmp/r', baseBranch: 'main' }], harnesses: { overrides: {} } }

    const sMount = await mountEl(React.createElement(SettingsTab, { settings, providers, harnesses, onMessage: vi.fn(), onRefresh: vi.fn() }))
    expect(sMount.host.textContent).toContain('已就绪 · 原生')
    expect(sMount.host.textContent).toContain('需登录 / 配置')
    expect(sMount.host.querySelector('[data-testid="uninstalled-harnesses-details"]')?.hasAttribute('open')).toBe(false)

    await React.act(async () => { (sMount.host.querySelector('[data-testid="harness-test-mcode"]') as HTMLButtonElement).click() })
    expect(sMount.host.textContent).toContain('ACP 握手通过（暖会话）')

    await React.act(async () => { (sMount.host.querySelector('[data-testid="harness-config-mcode"]') as HTMLButtonElement).click() })
    expect(sMount.host.textContent).toContain('使用原生登录与配置（默认，保留官方订阅/折扣）')

    const thread: ThreadRecord = { id: 'th-1', title: 'T', harness: 'mcode', editMode: 'worktree', workDir: '/tmp/r', status: 'idle', canSteer: false, createdAt: '', updatedAt: '' }
    const onThreadUpdated = vi.fn()
    const cMount = await mountEl(React.createElement(RichComposer, {
      mode: 'thread', threadId: 'th-1', workspaceId: 'ws-1', harnessId: 'mcode', harnessLabel: 'mcode · worktree',
      thread, hasHistory: true, harnesses, providers, settings, busy: false, canSteer: false,
      queuedMessages: [], pendingRulings: [], draftValue: '', onDraftChange: vi.fn(),
      onSend: vi.fn(async () => undefined), onAbort: vi.fn(async () => undefined),
      onSlashAction: vi.fn(async () => false), onHashSwitch: vi.fn(async () => undefined),
      onThreadUpdated, onResolveRuling: vi.fn(async () => undefined),
    }))
    await React.act(async () => { (cMount.host.querySelector('[data-testid="composer-harness-btn"]') as HTMLButtonElement).click() })
    expect(cMount.host.querySelector('[data-testid="composer-harness-opt-codex"]')).toBeTruthy()
    expect(cMount.host.querySelector('[data-testid="composer-handoff-codex"]')).toBeTruthy()

    await React.act(async () => { (cMount.host.querySelector('[data-testid="composer-model-select"]') as HTMLButtonElement).click() })
    await React.act(async () => { (cMount.host.querySelector('[data-testid="mp-opt-pinhaozhan::gpt-6-astra"]') as HTMLButtonElement).click() })
    expect(calls.some(c => c.url.includes('/api/threads/th-1') && c.body?.includes('gpt-6-astra'))).toBe(true)

    await React.act(async () => { (cMount.host.querySelector('[data-testid="composer-effort-high"]') as HTMLButtonElement).click() })
    expect(calls.some(c => c.body?.includes('"effort":"high"'))).toBe(true)

    await React.act(async () => { (cMount.host.querySelector('[data-testid="composer-handoff-codex"]') as HTMLButtonElement).click() })
    expect(calls.some(c => c.url.includes('/api/threads/th-1/handoff'))).toBe(true)
    expect(onThreadUpdated).toHaveBeenCalled()
  })

  it('static hygiene: all new/edited harness UX files obey <=300 lines, <=15% comments, zero hex/inline style/transition-all', () => {
    const files = [
      'src/runtime/cli-adapters/types.ts', 'src/runtime/cli-adapters/local-config.ts',
      'src/runtime/cli-adapters/registry.ts', 'src/runtime/cli-adapters/handshake-probe.ts',
      'src/server/stage4-routes.ts', 'app/src/types.ts', 'app/src/types-collab.ts', 'app/src/lib/api.ts',
      'app/src/components/governance/SettingsHarnessesPanel.tsx', 'app/src/components/governance/SettingsTab.tsx',
      'app/src/components/governance/SettingsRoutingPanel.tsx', 'app/src/components/governance/RoutingProvidersSection.tsx',
      'app/src/components/governance/ProviderModelFilterPicker.tsx', 'app/src/components/governance/HarnessOverrideEditor.tsx',
      'app/src/components/governance/SegmentedControl.tsx', 'app/src/components/model-picker/ModelPickerPopover.tsx',
      'app/src/components/model-picker/model-picker-menu.ts', 'app/src/components/composer/ComposerTelemetryBar.tsx',
      'app/src/components/timeline/MessageTelemetryFooter.tsx', 'src/runtime/turn-telemetry.ts',
      'app/src/components/sidebar/NewThreadModal.tsx',
      'app/src/components/composer/ComposerHarnessMenu.tsx', 'app/src/components/composer/RichComposer.tsx',
      'app/src/components/DesktopSessionStage.tsx', 'app/src/App.tsx',
    ]
    for (const rel of files) {
      const src = readFileSync(join(process.cwd(), rel), 'utf8')
      const nonEmpty = src.split(/\r?\n/).filter(l => l.trim().length > 0)
      expect(nonEmpty.length, `${rel} non-empty lines`).toBeLessThanOrEqual(300)
      const comments = nonEmpty.filter(l => /^\s*(\/\/|\/\*|\*)/.test(l)).length
      expect(comments / nonEmpty.length, `${rel} comment ratio`).toBeLessThanOrEqual(0.15)
      if (rel.startsWith('app/src/')) {
        const hexCheck = rel === 'app/src/App.tsx' ? src.replace(/.*meta\[name="theme-color"\].*/g, '') : src
        expect(src, `${rel} inline style`).not.toMatch(/style\s*=|style=\{\{|cssText/)
        expect(hexCheck, `${rel} hex color`).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
        expect(src, `${rel} alert/confirm`).not.toMatch(/\bwindow\.(alert|confirm)\s*\(/)
      }
    }
    for (const css of ['app/src/styles/governance.css', 'app/src/styles/timeline.css']) {
      expect(readFileSync(join(process.cwd(), css), 'utf8')).not.toMatch(/#[0-9a-fA-F]{3,8}\b|transition\s*:\s*all\b/i)
    }
  })
})
