import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  PROVIDER_PRESETS,
  credentialRefForProvider,
  deleteByokProvider,
  listByokProviders,
  probeByokConnectivity,
  testByokProvider,
  updateSubagentModels,
  upsertByokProvider,
} from '../src/app/byok-providers.ts'
import { resolveRoleModel } from '../src/app/role-models.ts'
import { Settings } from '../src/app/settings.ts'
import { Store } from '../src/app/store.ts'
import { KV } from '../src/kv.ts'
import { SettingsSchema } from '../src/policy.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { testMachine } from './fixtures/deployment.ts'

let dir: string | undefined
let store: Store | undefined

afterEach(() => {
  store?.close()
  store = undefined
  if (dir) rmSync(dir, { recursive: true, force: true })
  dir = undefined
})

function makeFakeHost() {
  dir = mkdtempSync(join(tmpdir(), 'byok-test-'))
  store = new Store(join(dir, 'store.sqlite'))
  store.saveSettings(SettingsSchema.parse({
    eval: { mode: 'observe', timeoutSeconds: 120, model: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'low' } },
    executor: { model: null, maxWorkers: 3, directory: '', prepare: '', blockedCommands: [] },
    sources: { github: { enabled: false, config: {} } },
  }))
  const board = new HealthBoard()
  const sources = new SourceRegistry(() => store!.settings(), board)
  const ctx = new Context()

  const secrets = new Map<string, string>()
  const llmProviders: Record<string, Record<string, unknown>> = {}
  const subagentCfg: { enabled: boolean; allowedModels: { provider: string; model: string }[] } = { enabled: false, allowedModels: [] }
  let defaultModel: Record<string, unknown> = {}

  const fakeCreds = {
    describe: async (ref: string) => {
      const val = secrets.get(ref)
      return val ? { configured: true, source: 'file', writable: true, masked: `${val.slice(0, 3)}•••${val.slice(-4)}` } : { configured: false, writable: true }
    },
    resolve: async (ref: string) => {
      const val = secrets.get(ref)
      return val ? { value: val, source: 'file' } : undefined
    },
    set: async (ref: string, val: string) => { secrets.set(ref, val) },
    unset: async (ref: string) => { secrets.delete(ref) },
  }
  const fakeSettings = {
    writable: true,
    describe: () => [
      { ns: 'llm-pi-ai', value: { providers: structuredClone(llmProviders) } },
      { ns: 'subagent-model-selection-settings', value: structuredClone(subagentCfg) },
    ],
    update: async (ns: string, patch: Record<string, unknown>) => {
      if (ns === 'agent-default-model') defaultModel = { ...patch }
      if (ns === 'subagent-model-selection-settings') {
        subagentCfg.enabled = Boolean(patch['enabled'])
        subagentCfg.allowedModels = [...((patch['allowedModels'] as { provider: string; model: string }[]) ?? [])]
      }
    },
    mutate: async (ns: string, ops: ReadonlyArray<{ op: 'set' | 'unset'; path: readonly string[]; value?: unknown }>) => {
      if (ns !== 'llm-pi-ai') return
      for (const op of ops) {
        const key = op.path[1]
        if (op.path[0] === 'providers' && key) {
          if (op.op === 'set') llmProviders[key] = structuredClone(op.value as Record<string, unknown>)
          else delete llmProviders[key]
        }
      }
    },
  }
  const discoverModels = vi.fn(async (_ns: string, req: { apiKey?: string; baseURL?: string }) => {
    if (req.apiKey === 'sk-bad-secret-value') throw new Error('401 Unauthorized for key sk-bad-secret-value')
    return [{ id: 'kimi-k2.5', name: 'Kimi K2.5' }, { id: 'kimi-k2-thinking', name: 'Kimi K2 Thinking' }]
  })
  const resolveCallConfig = vi.fn(async (cfg: { provider: string; model: string; reasoningEffort?: string }) => {
    if (cfg.reasoningEffort) throw new Error('Reasoning effort unsupported on this model')
    return { provider: cfg.provider, model: cfg.model }
  })
  const fakeLlm = {
    listProviders: () => Object.keys(llmProviders).map(id => ({ id, name: String(llmProviders[id]?.['displayName'] ?? id) })),
    discoverModels,
    resolveCallConfig,
  }
  ctx.reflect.provide('settings' as never, fakeSettings)
  ctx.reflect.provide('credentials' as never, fakeCreds)
  ctx.reflect.provide('llm' as never, fakeLlm)

  const settingsSvc = new Settings({
    store, sources, engine: { policyChanged: () => {} }, health: board, context: ctx, lifetime: new AbortController().signal,
    sessions: { notify: () => {}, delivery: async () => 'injected', switchMasterModel: async () => {} },
    setup: { configured: () => true, hasGithub: () => false, checkAccounts: async () => {}, blockCommands: async () => {}, restart: () => {} },
    sourceHost: {} as never, requestPass: () => {},
  })
  void testMachine
  return { ctx, store, settingsSvc, secrets, llmProviders, getDefaultModel: () => defaultModel, discoverModels, resolveCallConfig }
}

describe('BYOK providers & role model management', () => {
  it('exposes official presets without requiring manual URLs and flags needsSetup until a usable provider exists', async () => {
    const h = makeFakeHost()
    expect(PROVIDER_PRESETS.map(p => p.id)).toEqual(expect.arrayContaining(['deepseek', 'kimi', 'glm', 'openrouter', 'openai', 'anthropic', 'custom']))
    const initial = await listByokProviders(h.ctx)
    expect(initial.writable).toBe(true)
    expect(initial.needsSetup).toBe(true)
    expect(initial.providers).toEqual([])
  })

  it('stores keys strictly in credentials, strips secret from error diagnostics, auto-replaces official defaults, and cleans up on delete', async () => {
    const h = makeFakeHost()
    const badTest = await testByokProvider(h.ctx, { api: 'openai-completions', baseURL: 'https://api.moonshot.cn/v1', apiKey: '  sk-bad-secret-value  ' })
    expect(badTest.ok).toBe(false)
    expect(badTest.error).toContain('鉴权失败')
    expect(badTest.error).not.toContain('sk-bad-secret-value')

    const goodTest = await testByokProvider(h.ctx, { api: 'openai-completions', baseURL: 'https://api.moonshot.cn/v1/', apiKey: '  sk-kimi-good-9999  ' })
    expect(goodTest).toMatchObject({ ok: true, discovered: [{ id: 'kimi-k2.5', name: 'Kimi K2.5' }, { id: 'kimi-k2-thinking', name: 'Kimi K2 Thinking' }] })

    const afterUpsert = await upsertByokProvider(h.ctx, h.store, h.settingsSvc, {
      id: 'kimi',
      presetId: 'kimi',
      api: 'openai-completions',
      baseURL: 'https://api.moonshot.cn/v1/',
      apiKey: '  sk-kimi-good-9999  ',
      models: [{ id: 'kimi-k2.5', name: 'Kimi K2.5' }],
      setAsDefault: true,
    })

    expect(afterUpsert.needsSetup).toBe(false)
    expect(afterUpsert.providers[0]).toMatchObject({
      id: 'kimi', baseURL: 'https://api.moonshot.cn/v1', keyConfigured: true, keyMasked: 'sk-•••9999', activeInLlm: true,
    })
    expect(h.secrets.get(credentialRefForProvider('kimi'))).toBe('sk-kimi-good-9999')
    // Ensure plaintext API key never entered Store settings or provider metadata!
    const storedRaw = JSON.stringify(h.store.settings()) + JSON.stringify(h.store.get(KV.settings.version(h.store.get(KV.settings.revision) ?? 0))) + JSON.stringify(h.llmProviders)
    expect(storedRaw).not.toContain('sk-kimi-good-9999')

    expect(h.getDefaultModel()).toEqual({ provider: 'kimi', model: 'kimi-k2.5' })
    expect(h.store.settings().eval.model).toMatchObject({ provider: 'kimi', model: 'kimi-k2.5' })
    expect(h.store.settings().executor.model).toMatchObject({ provider: 'kimi', model: 'kimi-k2.5' })

    // Reusing stored key when apiKey is omitted during subsequent test call
    const reuseRes = await testByokProvider(h.ctx, { providerId: 'kimi', api: 'openai-completions', baseURL: 'https://api.moonshot.cn/v1' })
    expect(reuseRes.ok).toBe(true)

    const afterSub = await updateSubagentModels(h.ctx, { enabled: true, allowedModels: [{ provider: 'kimi', model: 'kimi-k2.5' }] })
    expect(afterSub.subagentModels).toEqual({ enabled: true, allowedModels: [{ provider: 'kimi', model: 'kimi-k2.5' }] })

    const afterDel = await deleteByokProvider(h.ctx, 'kimi')
    expect(afterDel.providers).toEqual([])
    expect(afterDel.needsSetup).toBe(true)
    expect(h.secrets.size).toBe(0)
  })

  it('resolveRoleModel retries cleanly without reasoningEffort when an endpoint rejects effort parameters', async () => {
    const h = makeFakeHost()
    const resolved = await resolveRoleModel(h.ctx, { provider: 'kimi', model: 'kimi-k2.5', reasoningEffort: 'low' })
    expect(resolved).toEqual({ provider: 'kimi', model: 'kimi-k2.5' })
    expect(h.resolveCallConfig).toHaveBeenCalledTimes(2)
  })

  it('probeByokConnectivity tests real endpoints across protocols, retries max_completion_tokens, classifies HTTP errors, and sanitizes keys', async () => {
    const h = makeFakeHost()
    const emptyModel = await probeByokConnectivity(h.ctx, { api: 'openai-completions', baseURL: 'https://api.deepseek.com/v1', apiKey: 'sk-abc', modelId: '  ' })
    expect(emptyModel).toMatchObject({ ok: false, error: expect.stringContaining('模型 ID') })

    // 1) OpenAI Completions 400 max_completion_tokens fallback retry -> 200
    const mockOpenAi = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: 'Unsupported parameter: max_tokens. Use max_completion_tokens.' } }), { status: 400 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: 'ok' }), { status: 200 }))
    const openaiOk = await probeByokConnectivity(h.ctx, { api: 'openai-completions', baseURL: 'https://api.openai.com/v1/', apiKey: '  sk-openai-live-7777  ', modelId: 'o4-mini' }, mockOpenAi)
    expect(openaiOk).toMatchObject({ ok: true, status: 200, model: 'o4-mini', message: expect.stringContaining('连通正常 · o4-mini') })
    expect(openaiOk.latencyMs).toBeGreaterThanOrEqual(1)
    expect(mockOpenAi).toHaveBeenCalledTimes(2)
    expect(mockOpenAi.mock.calls[0]?.[0]).toBe('https://api.openai.com/v1/chat/completions')
    expect(JSON.parse(String(mockOpenAi.mock.calls[1]?.[1]?.body))).toMatchObject({ max_completion_tokens: 16 })

    // 2) Anthropic /v1/messages + x-api-key
    const mockAnthropic = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response('{}', { status: 200 }))
    const anthOk = await probeByokConnectivity(h.ctx, { api: 'anthropic-messages', baseURL: 'https://api.anthropic.com', apiKey: 'sk-ant-9999', modelId: 'claude-sonnet-4-20250514' }, mockAnthropic)
    expect(anthOk.ok).toBe(true)
    expect(mockAnthropic.mock.calls[0]?.[0]).toBe('https://api.anthropic.com/v1/messages')
    expect(mockAnthropic.mock.calls[0]?.[1]?.headers).toMatchObject({ 'x-api-key': 'sk-ant-9999', 'anthropic-version': '2023-06-01' })

    // 3) Gemini uses header key and never leaks secret into URL
    const mockGemini = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response('{}', { status: 200 }))
    const gemOk = await probeByokConnectivity(h.ctx, { api: 'google-generative-ai', baseURL: 'https://generativelanguage.googleapis.com', apiKey: 'AIzaTestKey1234', modelId: 'gemini-2.5-flash' }, mockGemini)
    expect(gemOk.ok).toBe(true)
    expect(String(mockGemini.mock.calls[0]?.[0])).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent')
    expect(String(mockGemini.mock.calls[0]?.[0])).not.toContain('AIzaTestKey1234')
    expect(mockGemini.mock.calls[0]?.[1]?.headers).toMatchObject({ 'x-goog-api-key': 'AIzaTestKey1234' })

    // 4) Status classification + secret redaction + stored key resolution
    await h.secrets.set(credentialRefForProvider('deepseek'), 'sk-stored-secret-9876')
    const mockFail = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: 'bad key sk-stored-secret-9876' } }), { status: 401 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ message: 'insufficient balance' }), { status: 402 }))
      .mockResolvedValueOnce(new Response('model not found', { status: 404 }))
      .mockResolvedValueOnce(new Response('rate limit', { status: 429 }))
      .mockRejectedValueOnce(new Error('ECONNREFUSED with sk-stored-secret-9876'))
    const r401 = await probeByokConnectivity(h.ctx, { providerId: 'deepseek', api: 'openai-completions', baseURL: 'https://api.deepseek.com/v1', modelId: 'deepseek-chat' }, mockFail)
    expect(r401).toMatchObject({ ok: false, status: 401, error: expect.stringContaining('鉴权失败') })
    expect(r401.error).not.toContain('sk-stored-secret-9876')
    expect((await probeByokConnectivity(h.ctx, { providerId: 'deepseek', api: 'openai-completions', baseURL: 'https://api.deepseek.com/v1', modelId: 'deepseek-chat' }, mockFail)).error).toContain('余额不足 (402)')
    expect((await probeByokConnectivity(h.ctx, { providerId: 'deepseek', api: 'openai-completions', baseURL: 'https://api.deepseek.com/v1', modelId: 'deepseek-chat' }, mockFail)).error).toContain('(404)')
    expect((await probeByokConnectivity(h.ctx, { providerId: 'deepseek', api: 'openai-completions', baseURL: 'https://api.deepseek.com/v1', modelId: 'deepseek-chat' }, mockFail)).error).toContain('(429)')
    const rNet = await probeByokConnectivity(h.ctx, { providerId: 'deepseek', api: 'openai-completions', baseURL: 'https://api.deepseek.com/v1', modelId: 'deepseek-chat' }, mockFail)
    expect(rNet.error).toContain('网络或连接失败')
    expect(rNet.error).not.toContain('sk-stored-secret-9876')
  })
})
