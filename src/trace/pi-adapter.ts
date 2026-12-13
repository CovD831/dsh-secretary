/** Pi 1.8.0 树形 JSONL 会话日志到统一无损 TraceEvent 的转换器与目录读取器。 */
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { FileEntry, SessionEntry } from '@earendil-works/pi-coding-agent'
import type { TraceEvent, TracePersistenceLike, TraceReadHandle, TraceSessionMetadata, TraceTokenUsage } from './types.ts'

const isRec = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === 'object' && !Array.isArray(v))

function toEpochMs(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw
  if (typeof raw === 'string' && raw) {
    const parsed = Date.parse(raw)
    if (Number.isFinite(parsed)) return parsed
  }
  return 0
}

function normalizePiUsage(raw: unknown): TraceTokenUsage | undefined {
  if (!isRec(raw)) return undefined
  const num = (k: string): number => (typeof raw[k] === 'number' && Number.isFinite(raw[k]) ? Number(raw[k]) : 0)
  const inputTokens = num('input') || num('inputTokens')
  const outputTokens = num('output') || num('outputTokens')
  const cacheReadTokens = num('cacheRead') || num('cacheReadTokens')
  const cacheWriteTokens = num('cacheWrite') || num('cacheWriteTokens')
  const reasoningTokens = num('reasoning') || num('reasoningTokens')
  const totalTokens = num('totalTokens') || (inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens)
  const cost = isRec(raw['cost']) && typeof raw['cost']['total'] === 'number' ? raw['cost']['total'] : undefined
  if (totalTokens === 0 && inputTokens === 0 && outputTokens === 0) return undefined
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
    ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
    ...(cost !== undefined ? { costTotal: cost } : {}),
  }
}

export function parsePiJsonl(raw: string): FileEntry[] {
  const entries: FileEntry[] = []
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const parsed = JSON.parse(trimmed) as FileEntry
      if (parsed && typeof parsed === 'object' && typeof parsed.type === 'string') entries.push(parsed)
    } catch { /* skip truncated trailing line */ }
  }
  return entries
}

/** 将 Pi 1.8.0 会话条目无损转换为单调递增 seq 的统一 TraceEvent 流（保留工具调用、diff、usage 与自定义扩展轨迹）。 */
export function piEntriesToTraceEvents(entries: readonly FileEntry[]): TraceEvent[] {
  const out: TraceEvent[] = []
  let seq = 0
  const push = (
    type: string,
    time: number,
    data: Record<string, unknown>,
    entry?: Pick<SessionEntry, 'id' | 'parentId'>,
  ) => {
    out.push({
      seq: seq++,
      time,
      type,
      ...(entry ? { entryId: entry.id, parentId: entry.parentId } : {}),
      data,
    })
  }

  for (const item of entries) {
    if (item.type === 'session') {
      push('session/header', toEpochMs(item.timestamp), {
        id: item.id,
        cwd: item.cwd,
        ...(item.parentSession ? { parentSession: item.parentSession } : {}),
        version: item.version ?? 3,
      })
      continue
    }

    const entry = item as SessionEntry
    const t = toEpochMs(entry.timestamp)

    if (entry.type === 'message' && isRec(entry.message)) {
      const msg = entry.message as Record<string, unknown>
      const role = typeof msg['role'] === 'string' ? msg['role'] : ''
      const mt = toEpochMs(msg['timestamp']) || t

      if (role === 'system') {
        push('system/message', mt, {
          content: msg['content'],
          ...(isRec(msg['sections']) ? { sections: msg['sections'] } : {}),
          ...(Array.isArray(msg['toolsAdded']) ? { toolsAdded: msg['toolsAdded'] } : {}),
        }, entry)
        continue
      }

      if (role === 'user') {
        push('user/message', mt, {
          role: 'user',
          content: msg['content'],
          source: isRec(msg['source']) ? msg['source'] : { kind: 'user' },
        }, entry)
        continue
      }

      if (role === 'assistant') {
        const usage = normalizePiUsage(msg['usage'])
        const stopReason = typeof msg['stopReason'] === 'string' ? msg['stopReason'] : undefined
        push('assistant/message', mt, {
          message: { role: 'assistant', content: msg['content'] },
          ...(usage ? { usage } : {}),
          ...(typeof msg['provider'] === 'string' ? { provider: msg['provider'] } : {}),
          ...(typeof msg['model'] === 'string' ? { model: msg['model'] } : {}),
          ...(typeof msg['thinkingLevel'] === 'string' ? { thinkingLevel: msg['thinkingLevel'] } : {}),
          ...(stopReason ? { stopReason } : {}),
          ...(typeof msg['rawStopReason'] === 'string' ? { rawStopReason: msg['rawStopReason'] } : {}),
          ...(typeof msg['responseId'] === 'string' ? { responseId: msg['responseId'] } : {}),
          ...(typeof msg['durationMs'] === 'number' ? { durationMs: msg['durationMs'] } : {}),
          ...(stopReason === 'aborted' ? { interrupted: true } : {}),
        }, entry)

        if (Array.isArray(msg['content'])) {
          for (const block of msg['content']) {
            if (isRec(block) && block['type'] === 'toolCall' && typeof block['name'] === 'string') {
              const args = block['arguments']
              push('tool/call', mt, {
                callId: String(block['id'] ?? ''),
                name: block['name'],
                arguments: typeof args === 'string' ? args : JSON.stringify(args ?? {}),
              }, entry)
            }
          }
        }
        continue
      }

      if (role === 'toolResult') {
        push('tool/result', mt, {
          message: {
            role: 'toolResult',
            toolCallId: String(msg['toolCallId'] ?? ''),
            toolName: String(msg['toolName'] ?? ''),
            content: msg['content'],
            isError: Boolean(msg['isError']),
          },
          ...(typeof msg['durationMs'] === 'number' ? { durationMs: msg['durationMs'] } : {}),
          ...(msg['details'] !== undefined ? { meta: msg['details'] } : {}),
        }, entry)
        continue
      }
    }

    if (entry.type === 'custom') {
      const evType = entry.customType.startsWith('trace_') || entry.customType.startsWith('gate_')
        ? `trace/${entry.customType}`
        : 'trace/custom'
      push(evType, t, {
        customType: entry.customType,
        ...(isRec(entry.data) ? entry.data : { data: entry.data }),
      }, entry)
      continue
    }

    if (entry.type === 'usage') {
      push('session/usage', t, {
        kind: entry.kind,
        provider: entry.provider,
        model: entry.model,
        usage: normalizePiUsage(entry.usage) ?? entry.usage,
        ...(entry.note ? { note: entry.note } : {}),
      }, entry)
      continue
    }

    push(`session/${entry.type}`, t, { ...(entry as unknown as Record<string, unknown>) }, entry)
  }

  return out
}

const MAX_TRACE_CACHE = 16
const MAX_HEADER_CACHE = 512

/** 基于本地目录的 Pi JSONL 轨迹只读存储（支持按 sessionId 或文件路径解析，自动缓存 mtime）。 */
export class PiSessionTraceStore implements TracePersistenceLike {
  private readonly dir: string
  private readonly cache = new Map<string, { mtimeMs: number; size: number; events: TraceEvent[]; meta: TraceSessionMetadata }>()
  private readonly headerCache = new Map<string, { mtimeMs: number; size: number; meta: TraceSessionMetadata }>()

  constructor(sessionsDir: string, private readonly maxCache = MAX_TRACE_CACHE) {
    this.dir = resolve(sessionsDir)
  }

  async flush(): Promise<void> {}

  resolveSessionFile(sessionIdOrPath: string): string | undefined {
    if (existsSync(sessionIdOrPath) && statSync(sessionIdOrPath).isFile()) return resolve(sessionIdOrPath)
    if (!existsSync(this.dir)) return undefined
    const direct = join(this.dir, sessionIdOrPath.endsWith('.jsonl') ? sessionIdOrPath : `${sessionIdOrPath}.jsonl`)
    if (existsSync(direct) && statSync(direct).isFile()) return direct
    const suffix = `_${sessionIdOrPath}.jsonl`
    for (const name of readdirSync(this.dir)) {
      if (name === sessionIdOrPath || name.endsWith(suffix)) {
        const full = join(this.dir, name)
        if (statSync(full).isFile()) return full
      }
    }
    return undefined
  }

  listSessions(): TraceSessionMetadata[] {
    if (!existsSync(this.dir)) return []
    const out: TraceSessionMetadata[] = []
    for (const name of readdirSync(this.dir).filter(n => n.endsWith('.jsonl')).sort()) {
      const meta = this.readHeaderMeta(join(this.dir, name))
      if (meta) out.push(meta)
    }
    return out
  }

  private readHeaderMeta(filePath: string): TraceSessionMetadata | undefined {
    try {
      const st = statSync(filePath)
      const cached = this.cache.get(filePath)
      if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached.meta
      const hCached = this.headerCache.get(filePath)
      if (hCached && hCached.mtimeMs === st.mtimeMs && hCached.size === st.size) return hCached.meta
      const buf = Buffer.allocUnsafe(Math.min(4096, Math.max(0, st.size)))
      let bytesRead = 0
      const fd = openSync(filePath, 'r')
      try { bytesRead = readSync(fd, buf, 0, buf.length, 0) } finally { closeSync(fd) }
      const firstLine = buf.toString('utf8', 0, bytesRead).split(/\r?\n/, 1)[0]?.trim()
      let header: (FileEntry & { type: 'session'; id?: string; cwd?: string; parentSession?: string; timestamp?: string }) | undefined
      if (firstLine?.startsWith('{')) {
        try {
          const parsed = JSON.parse(firstLine) as FileEntry
          if (parsed.type === 'session') header = parsed as typeof header
        } catch { /* 首行损坏时退化为文件路径标识 */ }
      }
      const meta: TraceSessionMetadata = {
        sessionId: header?.id ?? filePath,
        filePath,
        ...(header?.cwd ? { cwd: header.cwd } : {}),
        ...(header?.parentSession ? { parentSession: header.parentSession } : {}),
        ...(header?.timestamp ? { createdAt: header.timestamp } : {}),
      }
      if (!this.headerCache.has(filePath) && this.headerCache.size >= MAX_HEADER_CACHE) {
        const oldest = this.headerCache.keys().next().value
        if (oldest !== undefined) this.headerCache.delete(oldest)
      }
      this.headerCache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, meta })
      return meta
    } catch {
      return undefined
    }
  }

  private loadFile(filePath: string) {
    try {
      const st = statSync(filePath)
      const cached = this.cache.get(filePath)
      if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
        this.cache.delete(filePath)
        this.cache.set(filePath, cached)
        return cached
      }
      const entries = parsePiJsonl(readFileSync(filePath, 'utf8'))
      const header = entries.find(e => e.type === 'session') as (FileEntry & { type: 'session'; id?: string; cwd?: string; parentSession?: string; timestamp?: string }) | undefined
      const meta: TraceSessionMetadata = {
        sessionId: header?.id ?? filePath,
        filePath,
        ...(header?.cwd ? { cwd: header.cwd } : {}),
        ...(header?.parentSession ? { parentSession: header.parentSession } : {}),
        ...(header?.timestamp ? { createdAt: header.timestamp } : {}),
      }
      const value = { mtimeMs: st.mtimeMs, size: st.size, events: piEntriesToTraceEvents(entries), meta }
      if (this.cache.has(filePath)) this.cache.delete(filePath)
      else if (this.cache.size >= this.maxCache) {
        const oldest = this.cache.keys().next().value
        if (oldest !== undefined) this.cache.delete(oldest)
      }
      this.cache.set(filePath, value)
      return value
    } catch {
      return undefined
    }
  }

  async readAll(sessionIdOrPath: string): Promise<readonly TraceEvent[] | undefined> {
    const file = this.resolveSessionFile(sessionIdOrPath)
    return file ? this.loadFile(file)?.events : undefined
  }

  async open(sessionId: string, _mode: 'read'): Promise<TraceReadHandle> {
    const file = this.resolveSessionFile(sessionId)
    const events = file ? (this.loadFile(file)?.events ?? []) : []
    if (!file) throw new Error(`Trace session not found: ${sessionId}`)
    return {
      async read(offset: number, limit: number) {
        const slice = events.slice(offset, offset + limit)
        return { events: slice, eof: offset + slice.length >= events.length }
      },
      async [Symbol.asyncDispose]() {},
    }
  }
}
