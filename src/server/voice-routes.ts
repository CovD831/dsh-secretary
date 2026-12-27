/** 语音转写与双模配置 HTTP 路由（/api/voice/status | /api/voice/config | /api/voice/transcribe）。 */
import type { IncomingMessage } from 'node:http'
import { scrubSecretsFromText } from '../runtime/connectors/vault.ts'
import type { SecretaryHost } from '../runtime/secretary-host.ts'
import { probeVoiceStatus, saveVoiceConfig, transcribeVoiceAudio } from '../runtime/voice/voice-asr.ts'
import type { ExtraRouteHandler } from './http-server.ts'

const MAX_VOICE_JSON_BYTES = 18 * 1024 * 1024
const httpErr = (statusCode: number, code: string, msg: string) => Object.assign(new Error(msg), { statusCode, code })

async function readVoiceJson<T>(req: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buf.length
    if (size > MAX_VOICE_JSON_BYTES) throw httpErr(413, 'payload_too_large', '语音请求体超出 18MB 限制')
    chunks.push(buf)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  return (text ? JSON.parse(text) : {}) as T
}

function sendVoiceError(sendJson: (status: number, body: unknown) => void, err: unknown, secrets: readonly string[]): void {
  if (err instanceof SyntaxError) { sendJson(400, { ok: false, code: 'invalid_json', error: `JSON 请求体格式非法: ${err.message}` }); return }
  const rec = err && typeof err === 'object' ? (err as { statusCode?: unknown; code?: unknown }) : undefined
  const status = typeof rec?.statusCode === 'number' && rec.statusCode >= 400 && rec.statusCode < 600 ? rec.statusCode : 500
  const code = typeof rec?.code === 'string' && rec.code ? rec.code : (status === 400 ? 'bad_request' : 'voice_error')
  const rawMsg = err instanceof Error ? err.message : String(err)
  sendJson(status, { ok: false, code, error: scrubSecretsFromText(rawMsg, secrets) })
}

export function createVoiceRoutes(opts: {
  readonly stateDir: string
  readonly host: SecretaryHost
  readonly fetchImpl?: typeof fetch
  readonly getVaultSecrets?: () => readonly string[]
  readonly now?: () => number
}): ExtraRouteHandler {
  const secrets = () => opts.getVaultSecrets?.() ?? opts.host.vault.allValues()
  return async (req, _res, url, readJson, sendJson) => {
    const method = (req.method ?? 'GET').toUpperCase(), path = url.pathname
    try {
      if (method === 'GET' && path === '/api/voice/status') {
        sendJson(200, probeVoiceStatus(opts.stateDir, opts.host.vault))
        return true
      }
      if (method === 'PUT' && path === '/api/voice/config') {
        const body = await readJson<Record<string, unknown>>()
        saveVoiceConfig(opts.stateDir, body)
        sendJson(200, { ok: true, status: probeVoiceStatus(opts.stateDir, opts.host.vault) })
        return true
      }
      if (method === 'POST' && path === '/api/voice/transcribe') {
        const b = await readVoiceJson<{ audioBase64?: unknown; mimeType?: unknown; language?: unknown; workspaceId?: unknown }>(req)
        if (typeof b.audioBase64 !== 'string' || !b.audioBase64.trim()) throw httpErr(400, 'missing_audio', '缺少音频数据 audioBase64')
        const mimeType = typeof b.mimeType === 'string' && b.mimeType.trim() ? b.mimeType.trim() : 'audio/webm'
        const wsId = typeof b.workspaceId === 'string' && b.workspaceId.trim() ? b.workspaceId.trim() : undefined
        const workDir = wsId ? opts.host.getSettings().workspaces.find(w => w.id === wsId)?.repository : undefined
        const out = await transcribeVoiceAudio(
          {
            stateDir: opts.stateDir, vault: opts.host.vault,
            ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
            ...(opts.now ? { now: opts.now } : {}),
            getVaultSecrets: secrets,
          },
          {
            audioBase64: b.audioBase64, mimeType, workDir,
            ...(typeof b.language === 'string' && b.language.trim() ? { language: b.language.trim() } : {}),
          },
        )
        sendJson(200, out)
        return true
      }
      return false
    } catch (err) {
      sendVoiceError(sendJson, err, secrets())
      return true
    }
  }
}
