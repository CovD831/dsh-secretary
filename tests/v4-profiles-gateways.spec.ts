import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SettingsSchema } from '../src/policy.ts'
import { buildCapabilityPrompt, classifyCapabilityCommand, resolveCapabilitySandboxOpts } from '../src/runtime/capabilities.ts'
import { runExternalWorker } from '../src/runtime/cli-adapters/registry.ts'
import { discoverLocalGateway, readMagpieGatewayAddress, syncGatewayProvider } from '../src/runtime/gateway-discovery.ts'
import { buildCanonicalTargetKey, resolveAgentProfile } from '../src/runtime/profiles.ts'
import { ProviderManager } from '../src/runtime/providers.ts'
import { buildSandboxChildEnv, classifyToolRisk } from '../src/runtime/sandbox.ts'

const temps: string[] = []
function makeTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}
afterEach(() => {
  while (temps.length) {
    try { rmSync(temps.pop()!, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

describe('Wave 1 & 2: Magpie 网关发现、工位预设、解封 CLI 与能力包扣费审批门', () => {
  it('只读探测 Magpie gateway.json 并同步模型至 ProviderManager（支持显式模型解析）', async () => {
    const dir = makeTmp('gw-test-')
    const magpieCfg = join(dir, 'magpie-cfg')
    mkdirSync(magpieCfg, { recursive: true })
    writeFileSync(join(magpieCfg, 'gateway.json'), JSON.stringify({ port: 43425 }))
    expect(readMagpieGatewayAddress(magpieCfg)).toBe('http://127.0.0.1:43425')

    const mockFetch: typeof fetch = async url => {
      expect(String(url)).toBe('http://127.0.0.1:43425/v1/models')
      return new Response(JSON.stringify({
        data: [
          { id: 'sixoner/claude-opus-5-5', name: 'Claude Opus 5.5' },
          { id: 'workbuddy-ai/gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
          { id: 'workbuddy-ai/gpt-6.2-sol', name: 'GPT 6.2 Sol' },
        ],
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }

    const disc = await discoverLocalGateway({ configDir: magpieCfg, fetchImpl: mockFetch })
    expect(disc.ok).toBe(true)
    expect(disc.source).toBe('magpie-gateway-json')
    expect(disc.models).toHaveLength(3)

    const pm = await ProviderManager.create(join(dir, 'state'))
    const synced = await syncGatewayProvider(pm, { configDir: magpieCfg, fetchImpl: mockFetch })
    expect(synced.provider?.id).toBe('magpie')
    expect(synced.provider?.models).toHaveLength(3)

    // 显式模型解析：支持 (provider, model)、复合串与跨源查找
    expect(pm.resolveExplicitModel('magpie', 'workbuddy-ai/gemini-4-hydrogen')?.id).toBe('workbuddy-ai/gemini-4-hydrogen')
    expect(pm.resolveExplicitModel(undefined, 'magpie/workbuddy-ai/gpt-6.2-sol')?.id).toBe('workbuddy-ai/gpt-6.2-sol')
    expect(pm.resolveExplicitModel(undefined, 'sixoner/claude-opus-5-5')?.provider).toBe('magpie')
    expect(pm.resolveExternalCliEnv('magpie', 'claude')).toEqual({ ANTHROPIC_BASE_URL: 'http://127.0.0.1:43425' })
    expect(pm.resolveExternalCliEnv('magpie', 'omp')).toEqual({ OPENAI_BASE_URL: 'http://127.0.0.1:43425/v1' })
  })

  it('Profile 解析支持正交组合、语义级 fallback 防环与同源 targetKey 检测', async () => {
    const dir = makeTmp('prof-test-')
    const pm = await ProviderManager.create(join(dir, 'state'))
    pm.upsertProvider({
      id: 'magpie', name: 'Magpie', api: 'openai-completions', baseUrl: 'http://127.0.0.1:3425/v1',
      models: [
        { id: 'workbuddy-ai/gemini-4-hydrogen', name: 'Gemini' },
        { id: 'workbuddy-ai/gpt-6.2-sol', name: 'GPT' },
      ],
    })
    const settings = SettingsSchema.parse({
      profiles: {
        lead: { label: '主帅', harness: 'claude', model: 'sixoner/claude-opus-5-5', fallbackProfile: 'ideator' },
        ideator: { label: '发散位', harness: 'pi', provider: 'magpie', model: 'workbuddy-ai/gemini-4-hydrogen', capabilities: ['gflow', 'colab'] },
        executor: { label: '执行位', harness: 'pi', provider: 'magpie', model: 'workbuddy-ai/gpt-6.2-sol' },
        loopA: { harness: 'codex', fallbackProfile: 'loopB' },
        loopB: { harness: 'codex', fallbackProfile: 'loopA' },
      },
    })

    // Claude 可用时走 lead
    const withClaude = resolveAgentProfile('lead', settings, { availableHarnesses: new Set(['pi', 'claude']), providers: pm })
    expect(withClaude.harness).toBe('claude')
    expect(withClaude.resolvedFromFallback).toBe(false)

    // Claude 不可用时语义降级到 ideator，且与 ideator 产出完全相同的 targetKey（支撑跳过自审）
    const noClaude = resolveAgentProfile('lead', settings, { availableHarnesses: new Set(['pi']), providers: pm })
    const ideator = resolveAgentProfile('ideator', settings, { availableHarnesses: new Set(['pi']), providers: pm })
    expect(noClaude.resolvedFromFallback).toBe(true)
    expect(noClaude.resolvedProfileId).toBe('ideator')
    expect(noClaude.targetKey).toBe(ideator.targetKey)
    expect(noClaude.targetKey).toBe(buildCanonicalTargetKey({ harness: 'pi', provider: 'magpie', model: 'workbuddy-ai/gemini-4-hydrogen' }))

    // 循环 fallback 防死循环
    const cyclic = resolveAgentProfile('loopA', settings, { availableHarnesses: new Set(['pi']), providers: pm })
    expect(cyclic.harness).toBe('pi')
  })

  it('gflow / colab 能力包：只读命令放行、扣费/租卡与未知子命令强制 ask，且最小化放行 XDG 配置', () => {
    expect(classifyCapabilityCommand('gflow credits')?.action).toBe('readonly')
    expect(classifyCapabilityCommand('gflow auth status')?.action).toBe('readonly')
    expect(classifyCapabilityCommand('colab-kit status')?.action).toBe('readonly')
    expect(classifyCapabilityCommand('colab-kit stop-all')?.action).toBe('readonly')

    expect(classifyCapabilityCommand('gflow video --prompt "cat" --max-credits 10')?.action).toBe('spend')
    expect(classifyCapabilityCommand('gflow image --prompt "logo"')?.action).toBe('spend')
    expect(classifyCapabilityCommand('colab-kit launch --gpu l4')?.action).toBe('spend')
    expect(classifyCapabilityCommand('colab new --gpu t4')?.action).toBe('spend')
    // 未知子命令按三态诚实保守标 spend
    expect(classifyCapabilityCommand('gflow mystery-subcmd')?.action).toBe('spend')

    expect(classifyToolRisk('bash', { command: 'gflow video --prompt hi' }, '/tmp/w').risk).toBe('ask')
    expect(classifyToolRisk('bash', { command: 'colab-kit launch' }, '/tmp/w').risk).toBe('ask')
    expect(classifyToolRisk('bash', { command: 'gflow credits' }, '/tmp/w').risk).toBe('safe')

    const opts = resolveCapabilitySandboxOpts(['gflow', 'colab'], '/Users/demo')
    expect(opts.preserveXdgConfig).toBe(true)
    expect(opts.extraWriteDirs).toContain('/Users/demo/.config/gflow')
    expect(opts.extraWriteDirs).toContain('/Users/demo/.config/colab-infra')

    const preservedEnv = buildSandboxChildEnv({ XDG_CONFIG_HOME: '/Users/demo/.config' }, '/tmp/t')
    expect(preservedEnv.XDG_CONFIG_HOME).toBe('/Users/demo/.config')
    const isolatedEnv = buildSandboxChildEnv({ XDG_CONFIG_HOME: '/Users/demo/.config' }, '/tmp/t', { preserveXdgConfig: false })
    expect(isolatedEnv.XDG_CONFIG_HOME).toBe('/tmp/t/pm-cache/config')

    expect(buildCapabilityPrompt(['gflow', 'colab'], '/tmp/w')).toContain('--max-credits')
  })

  it('Claude Adapter 默认继承本机 MCP/Skills，仅在 strictIsolation=true 时启用纯净隔离标志', async () => {
    const dir = makeTmp('cl-iso-')
    const workDir = join(dir, 'work')
    mkdirSync(workDir, { recursive: true })
    const argsLog = join(dir, 'args.json')
    const mockCli = join(dir, 'mock-claude.mjs')
    writeFileSync(mockCli, `#!/usr/bin/env node
import { writeFileSync } from 'node:fs'
writeFileSync(${JSON.stringify(argsLog)}, JSON.stringify(process.argv.slice(2)))
console.log(JSON.stringify({ type: 'result', result: 'ok' }))
`, { mode: 0o755 })
    chmodSync(mockCli, 0o755)

    await runExternalWorker({ harness: 'claude', taskId: 't-default', mode: 'coding', workDir, tempDir: dir, prompt: 'hi', config: { command: mockCli } })
    const defArgs = JSON.parse(readFileSync(argsLog, 'utf8')) as string[]
    expect(defArgs).not.toContain('--strict-mcp-config')
    expect(defArgs).not.toContain('--disable-slash-commands')

    await runExternalWorker({ harness: 'claude', taskId: 't-strict', mode: 'coding', workDir, tempDir: dir, prompt: 'hi', config: { command: mockCli, strictIsolation: true } })
    const strictArgs = JSON.parse(readFileSync(argsLog, 'utf8')) as string[]
    expect(strictArgs).toContain('--strict-mcp-config')
    expect(strictArgs).toContain('--disable-slash-commands')
  })
})
