/** 模块评估器与在线账本 HTTP 路由（/api/eval/ledger、/api/eval/cases、/api/eval/capture、/api/eval/replay）。 */
import { dirname, join } from 'node:path'
import { readFileSync } from 'node:fs'
import type { ModuleManager } from '../modules/loader.ts'
import type { SidecarManifest } from '../modules/types.ts'
import type { SecretaryHost } from '../runtime/secretary-host.ts'
import type { ExtraRouteHandler } from '../server/http-server.ts'
import { computeModuleLedger } from './ledger.ts'
import { captureTraceToReplayCase, createSidecarReplayEvaluator, loadReplayCases, runPairedModuleReplay } from './replay.ts'

export function createEvalRoutes(host: SecretaryHost, modules: ModuleManager): ExtraRouteHandler {
  const evalDir = join(host.stateDir, 'eval')

  return async (req, _res, url, readJson, sendJson) => {
    const method = (req.method ?? 'GET').toUpperCase()
    const p = url.pathname

    if (method === 'GET' && p === '/api/eval/ledger') {
      const report = await computeModuleLedger({ db: host.store.db, memoryDir: host.memoryDir })
      sendJson(200, report)
      return true
    }

    if (method === 'GET' && p === '/api/eval/cases') {
      sendJson(200, { items: loadReplayCases(evalDir) })
      return true
    }

    if (method === 'POST' && p === '/api/eval/capture') {
      const body = await readJson<{ taskId?: string; sessionId?: string; caseId?: string; family?: string; expected?: 'clean' | 'defect'; note?: string }>()
      const task = body.taskId ? host.tasks.get(body.taskId) : undefined
      const target = body.sessionId ?? task?.sessionFile ?? task?.sessionId
      if (!target) { sendJson(400, { error: '请提供有效的 taskId 或 sessionId' }); return true }
      const expected = body.expected === 'defect' ? 'defect' : 'clean'
      const caseId = body.caseId?.trim() || `case-${(body.taskId ?? 'sess').replace(/[^a-zA-Z0-9._-]/g, '-')}`
      const family = body.family?.trim() || 'general'
      const rec = await captureTraceToReplayCase({
        evalDir,
        traceStore: host.traceStore,
        sessionIdOrPath: target,
        caseId,
        family,
        expected,
        ...(body.note ? { note: body.note } : {}),
      })
      sendJson(200, rec)
      return true
    }

    if (method === 'POST' && p === '/api/eval/replay') {
      const body = await readJson<{ moduleId?: string }>()
      if (!body.moduleId) { sendJson(400, { error: 'moduleId 不能为空' }); return true }
      const mod = modules.get(body.moduleId)
      if (!mod) { sendJson(404, { error: `模块不存在: ${body.moduleId}` }); return true }
      if (mod.error) { sendJson(400, { error: `模块加载失败，无法回放: ${mod.error}` }); return true }
      if (mod.kind !== 'sidecar') { sendJson(400, { error: `当前接口支持 sidecar 模块配对回放，收到 kind=${mod.kind}` }); return true }
      const manifest = JSON.parse(readFileSync(mod.path, 'utf8')) as SidecarManifest
      const cases = loadReplayCases(evalDir)
      const report = await runPairedModuleReplay({
        moduleId: mod.id,
        cases,
        candidate: createSidecarReplayEvaluator(manifest, dirname(mod.path)),
      })
      sendJson(200, report)
      return true
    }

    return false
  }
}
