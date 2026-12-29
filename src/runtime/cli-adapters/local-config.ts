/** 只读探测本机外部 CLI 非敏感配置（当前默认模型、Endpoint、已声明模型清单）；严禁读取或透出任何密钥，严禁触碰 ~/.dsh。 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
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

function inspectMcodeConfig(home: string): HarnessDetectedConfig | undefined {
  for (const [rel, cfgPath] of [['~/.minimax/config.yaml', join(home, '.minimax', 'config.yaml')], ['~/.mcode/config.yaml', join(home, '.mcode', 'config.yaml')]] as const) {
    if (!existsSync(cfgPath)) continue
    let text: string
    try { text = readFileSync(cfgPath, 'utf8') } catch { continue }
    const model = /^model\s*:\s*["']?([^"'\r\n#]+)["']?/m.exec(text)?.[1]?.trim() || undefined
    const effort = /^\s*effort\s*:\s*["']?([^"'\r\n#]+)["']?/m.exec(text)?.[1]?.trim() || undefined
    if (model || effort) {
      return { ...(model ? { model, availableModels: [model] } : {}), ...(effort ? { effort } : {}), source: rel }
    }
  }
  return undefined
}

function inspectFirstJsonConfig(candidates: ReadonlyArray<readonly [string, string]>): HarnessDetectedConfig | undefined {
  for (const [source, cfgPath] of candidates) {
    const hit = inspectJsonModelConfig(cfgPath, source)
    if (hit) return hit
  }
  return undefined
}

export function inspectLocalHarnessConfig(
  id: WorkerHarnessId,
  homeDir = homedir(),
): HarnessDetectedConfig | undefined {
  switch (id) {
    case 'claude': return inspectClaudeConfig(homeDir)
    case 'codex': return inspectCodexConfig(homeDir)
    case 'mcode': return inspectMcodeConfig(homeDir)
    case 'opencode': return inspectJsonModelConfig(join(homeDir, '.config', 'opencode', 'opencode.json'), '~/.config/opencode/opencode.json')
    case 'omp': return inspectJsonModelConfig(join(homeDir, '.omp', 'settings.json'), '~/.omp/settings.json')
    case 'agy': return inspectFirstJsonConfig([
      ['~/.gemini/antigravity-cli/settings.json', join(homeDir, '.gemini', 'antigravity-cli', 'settings.json')],
      ['~/.gemini/config/settings.json', join(homeDir, '.gemini', 'config', 'settings.json')],
      ['~/.gemini/settings.json', join(homeDir, '.gemini', 'settings.json')],
    ])
    case 'gemini': return inspectJsonModelConfig(join(homeDir, '.gemini', 'settings.json'), '~/.gemini/settings.json')
    case 'dsh':
    case 'pi':
      return undefined
  }
}

function hasNonEmptyFile(p: string): boolean {
  try { return existsSync(p) && statSync(p).size > 2 } catch { return false }
}

function hasNonLockAuthEntries(dir: string): boolean {
  try {
    if (!existsSync(dir)) return false
    return readdirSync(dir).some(name => !name.startsWith('.') && !name.endsWith('.lock'))
  } catch { return false }
}

/** 只读检查本机客户端原生登录状态（只看目录/非空文件与非密配置是否存在，绝不读取密钥内容）。 */
export function inspectLocalHarnessAuth(
  id: WorkerHarnessId,
  homeDir = homedir(),
  detected?: HarnessDetectedConfig,
): { readonly hasNativeAuth: boolean; readonly detail?: string } {
  switch (id) {
    case 'mcode': {
      const hasDir = hasNonLockAuthEntries(join(homeDir, '.minimax', 'auth')) || hasNonLockAuthEntries(join(homeDir, '.mcode', 'auth'))
      if (hasDir) return { hasNativeAuth: true, detail: '已通过原生 mcode login 认证（保留闲时折扣）' }
      if (process.env.MINIMAX_API_KEY || process.env.MCODE_PROVIDER_API_KEY) {
        return { hasNativeAuth: true, detail: '已检测到环境变量凭据' }
      }
      return { hasNativeAuth: false }
    }
    case 'codex': {
      if (hasNonEmptyFile(join(homeDir, '.codex', 'auth.json'))) return { hasNativeAuth: true, detail: '已通过原生 Codex 登录认证' }
      if (process.env.OPENAI_API_KEY) return { hasNativeAuth: true, detail: '已检测到 OPENAI_API_KEY 环境变量' }
      if (detected?.baseUrl) return { hasNativeAuth: true, detail: `已配置原生端点 ${detected.baseUrl}` }
      return { hasNativeAuth: false }
    }
    case 'claude': {
      const hasCred = hasNonEmptyFile(join(homeDir, '.claude', '.credentials.json')) || hasNonEmptyFile(join(homeDir, '.claude.json'))
      if (detected?.baseUrl) {
        const isLocal = /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?/i.test(detected.baseUrl)
        return {
          hasNativeAuth: true,
          detail: isLocal ? `配置指向本地网关 ${detected.baseUrl}，建议点「测通」确认在线` : `已配置原生端点 ${detected.baseUrl}`,
        }
      }
      if (hasCred) return { hasNativeAuth: true, detail: '已检测到 Claude Code 原生登录态' }
      if (process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN) return { hasNativeAuth: true, detail: '已检测到 Anthropic 环境变量凭据' }
      return { hasNativeAuth: false }
    }
    case 'agy':
      if (hasNonEmptyFile(join(homeDir, '.gemini', 'antigravity-cli', 'oauth_creds.json')) || hasNonEmptyFile(join(homeDir, '.gemini', 'config', 'oauth_creds.json')) || hasNonEmptyFile(join(homeDir, '.gemini', 'oauth_creds.json')) || hasNonLockAuthEntries(join(homeDir, '.gemini', 'antigravity-cli')) || hasNonLockAuthEntries(join(homeDir, '.gemini', 'config'))) {
        return { hasNativeAuth: true, detail: '已检测到 Antigravity（Gemini 订阅）原生登录与配置' }
      }
      if (process.env.GEMINI_API_KEY || detected?.model) return { hasNativeAuth: true, detail: '已检测到环境变量或 Antigravity 本地配置' }
      return { hasNativeAuth: false }
    case 'gemini':
      if (hasNonEmptyFile(join(homeDir, '.gemini', 'oauth_creds.json'))) return { hasNativeAuth: true, detail: '已检测到 Google 原生 OAuth 登录态' }
      if (process.env.GEMINI_API_KEY || detected?.model) return { hasNativeAuth: true, detail: '已检测到环境变量或本地配置' }
      return { hasNativeAuth: false }
    case 'opencode':
    case 'omp':
      return detected?.model ? { hasNativeAuth: true, detail: `已配置本地模型 ${detected.model}` } : { hasNativeAuth: false }
    case 'pi':
    case 'dsh':
      return { hasNativeAuth: false }
  }
}
