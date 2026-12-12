/** 只读探测本机外部 CLI 非敏感配置（当前默认模型、Endpoint、已声明模型清单）；严禁读取或透出任何密钥，严禁触碰 ~/.dsh。 */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { HarnessDetectedConfig, WorkerHarnessId } from './types.ts'

const isRec = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === 'object' && !Array.isArray(v))
const asStr = (v: unknown): string | undefined => (typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined)
const MAX_MODELS = 40

function resolveClaudeAlias(model: string | undefined, env: Record<string, unknown>): string | undefined {
  if (!model) return asStr(env.ANTHROPIC_MODEL)
  const lower = model.toLowerCase()
  const mapped = lower.startsWith('opus')
    ? asStr(env.ANTHROPIC_DEFAULT_OPUS_MODEL)
    : lower.startsWith('sonnet')
      ? asStr(env.ANTHROPIC_DEFAULT_SONNET_MODEL)
      : lower.startsWith('haiku')
        ? asStr(env.ANTHROPIC_DEFAULT_HAIKU_MODEL)
        : lower.startsWith('fable')
          ? asStr(env.ANTHROPIC_DEFAULT_FABLE_MODEL)
          : undefined
  return mapped && mapped !== model ? `${model} -> ${mapped}` : model
}

function inspectClaudeConfig(home: string): HarnessDetectedConfig | undefined {
  const cfgPath = join(home, '.claude', 'settings.json')
  if (!existsSync(cfgPath)) return undefined
  let parsed: unknown
  try { parsed = JSON.parse(readFileSync(cfgPath, 'utf8')) } catch { return undefined }
  if (!isRec(parsed)) return undefined

  const env = isRec(parsed.env) ? parsed.env : {}
  const baseUrl = asStr(env.ANTHROPIC_BASE_URL)
  const model = resolveClaudeAlias(asStr(parsed.model), env)
  const effort = asStr(parsed.effortLevel) ?? asStr(env.CLAUDE_CODE_EFFORT_LEVEL)

  const seen = new Set<string>()
  const pushModel = (v: unknown) => {
    const s = asStr(v)
    if (s && seen.size < MAX_MODELS) seen.add(s)
  }
  for (const k of [
    'ANTHROPIC_MODEL',
    'ANTHROPIC_DEFAULT_OPUS_MODEL',
    'ANTHROPIC_DEFAULT_SONNET_MODEL',
    'ANTHROPIC_DEFAULT_HAIKU_MODEL',
    'ANTHROPIC_SMALL_FAST_MODEL',
    'CLAUDE_CODE_SUBAGENT_MODEL',
    'CLAUDE_CODE_AUTO_MODE_MODEL',
    'ANTHROPIC_REASONING_MODEL',
  ]) pushModel(env[k])

  const caps = asStr(env.CLAUDE_CODE_MODEL_CAPABILITIES)
  if (caps) {
    for (const seg of caps.split(';')) {
      const name = seg.split('=')[0]?.trim()
      if (name && !name.startsWith('mythos-magpie-')) pushModel(name)
    }
  }
  if (isRec(parsed.modelSettings)) {
    for (const k of Object.keys(parsed.modelSettings)) {
      if (!k.startsWith('mythos-magpie-')) pushModel(k)
    }
  }

  const availableModels = [...seen]
  if (!model && !baseUrl && availableModels.length === 0) return undefined
  return {
    ...(model ? { model } : {}),
    ...(baseUrl ? { baseUrl } : {}),
    ...(effort ? { effort } : {}),
    ...(availableModels.length > 0 ? { availableModels } : {}),
    source: '~/.claude/settings.json',
  }
}

function inspectCodexConfig(home: string): HarnessDetectedConfig | undefined {
  const cfgPath = join(home, '.codex', 'config.toml')
  if (!existsSync(cfgPath)) return undefined
  let text: string
  try { text = readFileSync(cfgPath, 'utf8') } catch { return undefined }

  const matchKey = (key: string) => {
    const m = new RegExp(`^\\s*${key}\\s*=\\s*["']([^"']+)["']`, 'm').exec(text)
    return m?.[1]?.trim() || undefined
  }
  const model = matchKey('model')
  const effort = matchKey('model_reasoning_effort')
  const baseUrl = matchKey('base_url')
  if (!model && !effort && !baseUrl) return undefined
  return {
    ...(model ? { model } : {}),
    ...(baseUrl ? { baseUrl } : {}),
    ...(effort ? { effort } : {}),
    ...(model ? { availableModels: [model] } : {}),
    source: '~/.codex/config.toml',
  }
}

function inspectJsonModelConfig(cfgPath: string, source: string): HarnessDetectedConfig | undefined {
  if (!existsSync(cfgPath)) return undefined
  let parsed: unknown
  try { parsed = JSON.parse(readFileSync(cfgPath, 'utf8')) } catch { return undefined }
  if (!isRec(parsed)) return undefined
  const model = asStr(parsed.model)
  if (!model) return undefined
  return { model, availableModels: [model], source }
}

export function inspectLocalHarnessConfig(
  id: WorkerHarnessId,
  homeDir = homedir(),
): HarnessDetectedConfig | undefined {
  switch (id) {
    case 'claude': return inspectClaudeConfig(homeDir)
    case 'codex': return inspectCodexConfig(homeDir)
    case 'opencode': return inspectJsonModelConfig(join(homeDir, '.config', 'opencode', 'opencode.json'), '~/.config/opencode/opencode.json')
    case 'omp': return inspectJsonModelConfig(join(homeDir, '.omp', 'settings.json'), '~/.omp/settings.json')
    case 'gemini':
    case 'agy': return inspectJsonModelConfig(join(homeDir, '.gemini', 'settings.json'), '~/.gemini/settings.json')
    case 'dsh':
    case 'pi':
      return undefined
  }
}
