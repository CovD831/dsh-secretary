/** BYOK 厂商官方预设清单与通用类型定义（DeepSeek / Kimi / GLM / 硅基流动 / OpenRouter / OpenAI / Anthropic / 自定义）。 */
export type ProviderApiProtocol = 'openai-completions' | 'openai-responses' | 'anthropic-messages' | 'google-generative-ai'

export interface ByokModelSpec {
  readonly id: string
  readonly name: string
  readonly reasoningEfforts?: Record<string, string>
}

export interface ByokProviderPreset {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly api: ProviderApiProtocol
  readonly baseURL: string
  readonly allowEmptyKey?: boolean
  readonly defaultModels: readonly ByokModelSpec[]
  readonly compat?: Record<string, unknown>
}

export interface ConfiguredByokProvider {
  readonly id: string
  readonly displayName: string
  readonly presetId?: string
  readonly api: ProviderApiProtocol
  readonly baseURL: string
  readonly apiKeyEnv: string
  readonly keyConfigured: boolean
  readonly keyMasked?: string
  readonly models: readonly ByokModelSpec[]
  readonly activeInLlm: boolean
}

export interface SubagentModelSelectionView {
  readonly enabled: boolean
  readonly allowedModels: readonly { readonly provider: string; readonly model: string }[]
}

export interface ProbeByokResult {
  readonly ok: boolean
  readonly latencyMs: number
  readonly status?: number
  readonly model: string
  readonly message?: string
  readonly error?: string
}

export interface ByokProvidersView {
  readonly writable: boolean
  readonly presets: readonly ByokProviderPreset[]
  readonly providers: readonly ConfiguredByokProvider[]
  readonly subagentModels: SubagentModelSelectionView
  readonly needsSetup: boolean
}

export interface UpsertByokProviderInput {
  readonly id: string
  readonly displayName?: string
  readonly presetId?: string
  readonly api: ProviderApiProtocol
  readonly baseURL: string
  readonly apiKey?: string
  readonly models: readonly ByokModelSpec[]
  readonly setAsDefault?: boolean
  readonly defaultModel?: string
  readonly executorModel?: string
}

export const PROVIDER_PRESETS: readonly ByokProviderPreset[] = [
  {
    id: 'deepseek',
    name: 'DeepSeek 官方 API',
    description: '只需填写 DeepSeek API Key，已预置推理兼容与推荐模型。',
    api: 'openai-completions',
    baseURL: 'https://api.deepseek.com/v1',
    defaultModels: [
      { id: 'deepseek-chat', name: 'DeepSeek-V3 (Chat)' },
      { id: 'deepseek-reasoner', name: 'DeepSeek-R1 (Reasoner)', reasoningEfforts: { low: 'low', high: 'high' } },
    ],
    compat: { requiresReasoningContentOnAssistantMessages: true, thinkingFormat: 'deepseek' },
  },
  {
    id: 'kimi',
    name: 'Kimi / Moonshot',
    description: '月之暗面开放平台，只需填写 API Key。',
    api: 'openai-completions',
    baseURL: 'https://api.moonshot.cn/v1',
    defaultModels: [
      { id: 'kimi-k2.5', name: 'Kimi K2.5' },
      { id: 'kimi-k2-thinking', name: 'Kimi K2 Thinking' },
      { id: 'moonshot-v1-128k', name: 'Moonshot v1 128K' },
    ],
    compat: { requiresReasoningContentOnAssistantMessages: true },
  },
  {
    id: 'glm',
    name: 'GLM / 智谱开放平台',
    description: '智谱 BigModel，只需填写 API Key。',
    api: 'openai-completions',
    baseURL: 'https://open.bigmodel.cn/api/paas/v4',
    defaultModels: [
      { id: 'glm-4.7', name: 'GLM-4.7' },
      { id: 'glm-4.5', name: 'GLM-4.5' },
      { id: 'glm-4.5-air', name: 'GLM-4.5 Air' },
    ],
    compat: { requiresReasoningContentOnAssistantMessages: true, thinkingFormat: 'zai' },
  },
  {
    id: 'siliconflow',
    name: '硅基流动 SiliconFlow',
    description: '国内多模型聚合平台，填 Key 即用 DeepSeek/Qwen 等模型。',
    api: 'openai-completions',
    baseURL: 'https://api.siliconflow.cn/v1',
    defaultModels: [
      { id: 'deepseek-ai/DeepSeek-V3', name: 'DeepSeek-V3' },
      { id: 'deepseek-ai/DeepSeek-R1', name: 'DeepSeek-R1' },
    ],
    compat: { requiresReasoningContentOnAssistantMessages: true },
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    description: '多厂商海外路由聚合，只需填写 OpenRouter Key。',
    api: 'openai-completions',
    baseURL: 'https://openrouter.ai/api/v1',
    defaultModels: [
      { id: 'anthropic/claude-sonnet-4', name: 'Claude Sonnet 4' },
      { id: 'deepseek/deepseek-chat-v3-0324', name: 'DeepSeek V3' },
    ],
    compat: { thinkingFormat: 'openrouter' },
  },
  {
    id: 'openai',
    name: 'OpenAI',
    description: 'OpenAI 官方接口，只需填写 API Key。',
    api: 'openai-completions',
    baseURL: 'https://api.openai.com/v1',
    defaultModels: [
      { id: 'gpt-4.1', name: 'GPT-4.1' },
      { id: 'o4-mini', name: 'o4-mini' },
    ],
    compat: { thinkingFormat: 'openai' },
  },
  {
    id: 'anthropic',
    name: 'Anthropic Claude',
    description: 'Claude Messages 原生协议，只需填写 Anthropic Key。',
    api: 'anthropic-messages',
    baseURL: 'https://api.anthropic.com',
    defaultModels: [
      { id: 'claude-sonnet-4-20250514', name: 'Claude Sonnet 4' },
      { id: 'claude-haiku-4-5-20251001', name: 'Claude Haiku 4.5' },
    ],
  },
  {
    id: 'custom',
    name: '自定义接口',
    description: '自建中转站、Ollama/vLLM 本地服务或任意兼容端点（本地服务可留空 Key）。',
    api: 'openai-completions',
    baseURL: '',
    allowEmptyKey: true,
    defaultModels: [],
  },
]
