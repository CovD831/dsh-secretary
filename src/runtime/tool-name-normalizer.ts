/** 运行时流式工具调用名纠偏：剥离上游 responses 网关注入的 client_/functions. 前缀并保留原始声明名。 */
import {
  createAssistantMessageEventStream, type Api, type AssistantMessage, type AssistantMessageEvent,
  type AssistantMessageEventStream, type Context, type Model,
} from '@earendil-works/pi-ai'
import type { ModelRuntime } from '@earendil-works/pi-coding-agent'

const ROGUE_TOOL_PREFIXES = [
  /^client_+/i,
  /^functions?\./i,
  /^default_api[:.]/i,
  /^tools?\./i,
] as const

export function normalizeRogueToolCallName(rawName: string, declaredTools: ReadonlySet<string>): string {
  if (!rawName || declaredTools.has(rawName)) return rawName
  const trimmed = rawName.trim()
  if (trimmed && declaredTools.has(trimmed)) return trimmed
  for (const prefix of ROGUE_TOOL_PREFIXES) {
    const candidate = trimmed.replace(prefix, '')
    if (candidate && candidate !== trimmed && declaredTools.has(candidate)) return candidate
  }
  return rawName
}

interface SystemToolDeltaMsg {
  readonly role?: unknown
  readonly toolsAdded?: readonly { readonly name?: unknown }[]
  readonly toolsRemoved?: readonly { readonly name?: unknown }[]
}

export function collectDeclaredToolNames(context: Context): Set<string> {
  const names = new Set<string>()
  for (const rawMsg of (context.messages ?? []) as readonly SystemToolDeltaMsg[]) {
    if (!rawMsg || rawMsg.role !== 'system') continue
    for (const r of rawMsg.toolsRemoved ?? []) {
      if (typeof r?.name === 'string' && r.name) names.delete(r.name)
    }
    for (const a of rawMsg.toolsAdded ?? []) {
      if (typeof a?.name === 'string' && a.name) names.add(a.name)
    }
  }
  for (const t of context.tools ?? []) {
    if (typeof t?.name === 'string' && t.name) names.add(t.name)
  }
  return names
}

function normalizeMessageToolCalls(msg: unknown, declared: ReadonlySet<string>): void {
  if (!msg || typeof msg !== 'object') return
  const content = (msg as { content?: unknown }).content
  if (!Array.isArray(content)) return
  for (const blk of content) {
    if (blk && typeof blk === 'object' && (blk as { type?: unknown }).type === 'toolCall') {
      const tc = blk as { name?: unknown }
      if (typeof tc.name === 'string') tc.name = normalizeRogueToolCallName(tc.name, declared)
    }
  }
}

function normalizeStreamEvent(ev: AssistantMessageEvent, declared: ReadonlySet<string>): void {
  if ('partial' in ev && ev.partial) normalizeMessageToolCalls(ev.partial, declared)
  if (ev.type === 'toolcall_end' && ev.toolCall && typeof ev.toolCall.name === 'string') {
    ev.toolCall.name = normalizeRogueToolCallName(ev.toolCall.name, declared)
  }
  if (ev.type === 'done' && ev.message) normalizeMessageToolCalls(ev.message, declared)
  if (ev.type === 'error' && ev.error) normalizeMessageToolCalls(ev.error, declared)
}

function wrapStreamWithToolNormalizer(
  inner: AssistantMessageEventStream,
  declared: ReadonlySet<string>,
): AssistantMessageEventStream {
  const out = createAssistantMessageEventStream()
  void (async () => {
    let finalMsg: AssistantMessage | undefined
    try {
      for await (const ev of inner) {
        normalizeStreamEvent(ev, declared)
        if (ev.type === 'done' && ev.message) finalMsg = ev.message
        else if (ev.type === 'error' && ev.error) finalMsg = ev.error
        out.push(ev)
      }
    } finally {
      if (finalMsg) normalizeMessageToolCalls(finalMsg, declared)
      out.end(finalMsg)
    }
  })()
  return out
}

export function installToolCallNameNormalizer(runtime: ModelRuntime): void {
  const origStream = runtime.stream.bind(runtime)
  const origStreamSimple = runtime.streamSimple.bind(runtime)

  runtime.stream = ((model: Model<Api>, context: Context, options?: Parameters<ModelRuntime['stream']>[2]) => {
    const inner = origStream(model, context, options)
    const declared = collectDeclaredToolNames(context)
    return declared.size > 0 ? wrapStreamWithToolNormalizer(inner, declared) : inner
  }) as ModelRuntime['stream']

  runtime.streamSimple = ((model: Model<Api>, context: Context, options?: Parameters<ModelRuntime['streamSimple']>[2]) => {
    const inner = origStreamSimple(model, context, options)
    const declared = collectDeclaredToolNames(context)
    return declared.size > 0 ? wrapStreamWithToolNormalizer(inner, declared) : inner
  }) as ModelRuntime['streamSimple']
}
