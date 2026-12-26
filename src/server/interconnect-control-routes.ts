import { randomBytes, timingSafeEqual } from 'node:crypto'
import type { ModuleManager } from '../modules/index.ts'
import type { ConnectorVault } from '../runtime/connectors/vault.ts'
import {
  AGENT_PACK_MAX_BYTES, AgentPackSchema, computeAgentPackDigest, exportAgentPack,
  importAgentPack, InterconnectConfigSchema, OutboundPeerRefSchema, PeerEnvoyProfileSchema,
  SLUG_RE, type AgentPack, type InterconnectConfig, type PeerEnvoyStore,
} from '../runtime/interconnect/index.ts'
import { CODE_EXT_RE } from '../runtime/interconnect/types.ts'
import type { SecretaryHost } from '../runtime/secretary-host.ts'
import type { SkillRegistry } from '../runtime/skill-registry.ts'
import type { WorkflowRunner } from '../runtime/workflows/index.ts'
import type { WorkflowRecipeInput } from '../runtime/workflows/types.ts'
import type { ExtraRouteHandler } from './http-server.ts'
import { isPhysicalLoopback } from './mobile-net.ts'

export interface InterconnectControlRoutesDeps {
  readonly stateDir: string
  readonly host: SecretaryHost
  readonly envoyStore: PeerEnvoyStore
  readonly vault: ConnectorVault
  readonly workflows: WorkflowRunner
  readonly skills: SkillRegistry
  readonly modules?: ModuleManager
  readonly getVaultSecrets: () => readonly string[]
  readonly onToggleEnabled: () => Promise<void>
  readonly now?: () => Date
}

const httpErr = (statusCode: number, msg: string) => Object.assign(new Error(msg), { statusCode })
const LOOPBACK_ERR = '互联与能力包控制面仅限本机物理回环访问'
const HUMAN_REVEAL_HDR = 'x-dsh-human-reveal'
const ENVOYS_RE = /^\/api\/interconnect\/envoys\/([^/]+)$/
const GRANTS_RE = /^\/api\/interconnect\/grants\/([^/]+)$/
const PEERS_RE = /^\/api\/interconnect\/peers\/([^/]+)$/

const safeDecode = (raw: string): string => {
  try { return decodeURIComponent(raw) } catch { throw httpErr(400, 'URL 参数编码非法') }
}
const asRecord = (val: unknown, label = '请求体'): Record<string, unknown> => {
  if (!val || typeof val !== 'object' || Array.isArray(val)) throw httpErr(400, `${label}必须为 JSON 对象`)
  return val as Record<string, unknown>
}
const optStr = (val: unknown, field: string): string | undefined => {
  if (val === undefined) return undefined
  if (typeof val !== 'string') throw httpErr(400, `${field} 必须为字符串`)
  return val.trim()
}
const optStrArr = (val: unknown, field: string): string[] | undefined => {
  if (val === undefined) return undefined
  if (!Array.isArray(val) || val.some(x => typeof x !== 'string')) throw httpErr(400, `${field} 必须为字符串数组`)
  return val as string[]
}
const optNonNegInt = (val: unknown, field: string): number | undefined => {
  if (val === undefined) return undefined
  if (typeof val !== 'number' || !Number.isInteger(val) || val < 0) throw httpErr(400, `${field} 必须为非负整数`)
  return val
}
const optBool = (val: unknown, field: string): boolean | undefined => {
  if (val === undefined) return undefined
  if (typeof val !== 'boolean') throw httpErr(400, `${field} 必须为布尔值`)
  return val
}
const parse400 = <T>(fn: () => T): T => {
  try { return fn() } catch (err) {
    if (typeof (err as { statusCode?: unknown })?.statusCode === 'number') throw err
    throw httpErr(400, err instanceof Error ? err.message : String(err))
  }
}

function assertNoCodeFiles(obj: unknown): void {
  if (!obj || typeof obj !== 'object') return
  if (Array.isArray(obj)) { for (const x of obj) assertNoCodeFiles(x); return }
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    if ((k === 'file' || k === 'filename' || k === 'path') && typeof v === 'string' && CODE_EXT_RE.test(v)) throw httpErr(400, `AgentPack 硬拒代码文件: ${v}`)
    if (k === 'files' && v && typeof v === 'object') {
      for (const name of Object.keys(v as Record<string, unknown>)) if (CODE_EXT_RE.test(name)) throw httpErr(400, `AgentPack 硬拒代码文件: ${name}`)
    }
    assertNoCodeFiles(v)
  }
}

function verifyPackPreview(raw: unknown): AgentPack {
  const rawStr = typeof raw === 'string' ? raw : JSON.stringify(raw)
  if (rawStr === undefined || Buffer.byteLength(rawStr, 'utf8') > AGENT_PACK_MAX_BYTES) throw httpErr(400, `AgentPack 体积超过上限 (${AGENT_PACK_MAX_BYTES} bytes)`)
  const parsedObj = typeof raw === 'string' ? JSON.parse(raw) : raw
  assertNoCodeFiles(parsedObj)
  const parsed = AgentPackSchema.safeParse(parsedObj)
  if (!parsed.success) throw httpErr(400, `AgentPack 结构非法: ${parsed.error.issues[0]?.message ?? 'schema error'}`)
  const { integrityDigest, ...body } = parsed.data
  const a = Buffer.from(integrityDigest, 'utf8'), e = Buffer.from(computeAgentPackDigest(body), 'utf8')
  if (a.length !== e.length || !timingSafeEqual(a, e)) throw httpErr(400, 'AgentPack 完整性摘要校验失败（integrityDigest 不匹配）')
  return parsed.data
}

const summarizePack = (p: AgentPack) => ({
  name: p.name, description: p.description, integrityDigest: p.integrityDigest, digestKind: p.digestKind,
  skills: p.skills.map(s => s.slug), workflows: p.workflows.map(w => w.id), deposits: p.deposits.map(d => d.slug), publicMemoriesCount: p.publicMemories.length,
})

function sendCaught(sendJson: (status: number, body: unknown) => void, err: unknown): void {
  if (err instanceof SyntaxError) { sendJson(400, { error: `JSON 请求体格式非法：${err.message}` }); return }
  const rec = err && typeof err === 'object' ? (err as { statusCode?: unknown; name?: unknown; issues?: unknown }) : undefined
  if (rec?.name === 'ZodError' || Array.isArray(rec?.issues)) { sendJson(400, { error: err instanceof Error ? err.message : '参数校验失败' }); return }
  const status = typeof rec?.statusCode === 'number' && rec.statusCode >= 400 && rec.statusCode < 600 ? rec.statusCode : 500
  sendJson(status, { error: err instanceof Error ? err.message : String(err) })
}

const matchesControlPath = (p: string): boolean =>
  p === '/api/interconnect' || p.startsWith('/api/interconnect/') || p === '/api/agent-pack' || p.startsWith('/api/agent-pack/')

export function createInterconnectControlRoutes(deps: InterconnectControlRoutesDeps): ExtraRouteHandler {
  const now = deps.now ?? (() => new Date())
  const appendM0 = (type: `${string}.${string}`, payload: Record<string, unknown>) => {
    const at = now()
    deps.host.appender.append({ id: `interconnect:${type}:${at.getTime()}:${randomBytes(3).toString('hex')}`, at: at.toISOString(), stream: 'interconnect:human', type, source: { kind: 'human', ref: 'boss' }, evidence: [], taint: 'trusted', payload })
  }
  const hasHumanReveal = (hdrs: Record<string, unknown>) => hdrs[HUMAN_REVEAL_HDR] === '1'

  return async (req, _res, url, readJson, sendJson) => {
    const path = url.pathname
    if (!matchesControlPath(path)) return false
    if (!isPhysicalLoopback(req)) { sendJson(403, { error: LOOPBACK_ERR }); return true }
    const method = (req.method ?? 'GET').toUpperCase()
    try {
      if (method === 'GET' && path === '/api/interconnect/overview') {
        sendJson(200, { config: deps.envoyStore.getConfig(), envoys: deps.envoyStore.listEnvoys(), grants: deps.envoyStore.listGrants(), peers: deps.envoyStore.listPeers(), tasks: deps.envoyStore.listTasks(40), agentCardUrl: '/.well-known/agent-card.json' })
        return true
      }
      if (method === 'PATCH' && path === '/api/interconnect/config') {
        const b = asRecord(await readJson<unknown>()), patch: Partial<InterconnectConfig> = {}
        if (b.enabled !== undefined) patch.enabled = optBool(b.enabled, 'enabled')
        if (b.nodeDisplayName !== undefined) patch.nodeDisplayName = b.nodeDisplayName === null || b.nodeDisplayName === '' ? undefined : optStr(b.nodeDisplayName, 'nodeDisplayName')
        if (b.publicBaseUrl !== undefined) patch.publicBaseUrl = b.publicBaseUrl === null || b.publicBaseUrl === '' ? undefined : optStr(b.publicBaseUrl, 'publicBaseUrl')
        if (b.maxHops !== undefined) patch.maxHops = optNonNegInt(b.maxHops, 'maxHops')
        if (b.defaultWaitMs !== undefined) patch.defaultWaitMs = optNonNegInt(b.defaultWaitMs, 'defaultWaitMs')
        const config = deps.envoyStore.setConfig(parse400(() => InterconnectConfigSchema.parse({ ...deps.envoyStore.getConfig(), ...patch })))
        await deps.onToggleEnabled()
        sendJson(200, { config }); return true
      }
      const envoyMatch = ENVOYS_RE.exec(path)
      if (envoyMatch) {
        const id = safeDecode(envoyMatch[1]!)
        if (method === 'PUT') {
          if (!SLUG_RE.test(id)) throw httpErr(400, `非法外交分身 id: "${id}"`)
          const b = asRecord(await readJson<unknown>())
          const envoy = deps.envoyStore.upsertEnvoy(parse400(() => PeerEnvoyProfileSchema.parse({ ...b, id })))
          sendJson(200, { envoy, envoys: deps.envoyStore.listEnvoys() }); return true
        }
        if (method === 'DELETE') {
          if (!deps.envoyStore.deleteEnvoy(id)) throw httpErr(404, `未找到外交分身: ${id}`)
          sendJson(200, { ok: true, envoys: deps.envoyStore.listEnvoys() }); return true
        }
      }
      if (method === 'POST' && path === '/api/interconnect/grants') {
        if (!hasHumanReveal(req.headers)) { sendJson(403, { error: '签发外交访问令牌缺少人工确认头 X-DSH-Human-Reveal' }); return true }
        const b = asRecord(await readJson<unknown>()), name = optStr(b.name, 'name')
        if (!name) throw httpErr(400, '缺少授权名称 name')
        const issued = deps.envoyStore.issueGrant({
          name,
          ...(b.envoyId !== undefined ? { envoyId: optStr(b.envoyId, 'envoyId') } : {}),
          ...(b.allowedMemoryTopics !== undefined ? { allowedMemoryTopics: optStrArr(b.allowedMemoryTopics, 'allowedMemoryTopics') } : {}),
          ...(b.allowedWorkflowIds !== undefined ? { allowedWorkflowIds: optStrArr(b.allowedWorkflowIds, 'allowedWorkflowIds') } : {}),
          ...(b.dailyCallLimit !== undefined ? { dailyCallLimit: optNonNegInt(b.dailyCallLimit, 'dailyCallLimit') } : {}),
          ...(b.dailyTokenBudget !== undefined ? { dailyTokenBudget: optNonNegInt(b.dailyTokenBudget, 'dailyTokenBudget') } : {}),
        })
        appendM0('interconnect.grant_issued', { grantId: issued.grant.id, envoyId: issued.grant.envoyId, tokenMask: issued.grant.tokenMask })
        sendJson(201, { grant: issued.grant, plaintextToken: issued.plaintextToken }); return true
      }
      const grantMatch = GRANTS_RE.exec(path)
      if (grantMatch) {
        const id = safeDecode(grantMatch[1]!)
        if (method === 'PATCH') {
          const b = asRecord(await readJson<unknown>())
          const updated = deps.envoyStore.updateGrant(id, {
            ...(b.name !== undefined ? { name: optStr(b.name, 'name') } : {}),
            ...(b.allowedMemoryTopics !== undefined ? { allowedMemoryTopics: optStrArr(b.allowedMemoryTopics, 'allowedMemoryTopics') } : {}),
            ...(b.allowedWorkflowIds !== undefined ? { allowedWorkflowIds: optStrArr(b.allowedWorkflowIds, 'allowedWorkflowIds') } : {}),
            ...(b.dailyCallLimit !== undefined ? { dailyCallLimit: optNonNegInt(b.dailyCallLimit, 'dailyCallLimit') } : {}),
            ...(b.dailyTokenBudget !== undefined ? { dailyTokenBudget: optNonNegInt(b.dailyTokenBudget, 'dailyTokenBudget') } : {}),
            ...(b.revoked !== undefined ? { revoked: optBool(b.revoked, 'revoked') } : {}),
          })
          if (!updated) throw httpErr(404, `未找到入站授权: ${id}`)
          sendJson(200, { grant: updated }); return true
        }
        if (method === 'DELETE') {
          if (!deps.envoyStore.revokeGrant(id)) throw httpErr(404, `未找到入站授权: ${id}`)
          sendJson(200, { ok: true, grant: deps.envoyStore.getGrant(id) }); return true
        }
      }
      const peerMatch = PEERS_RE.exec(path)
      if (peerMatch) {
        const id = safeDecode(peerMatch[1]!)
        if (method === 'PUT') {
          if (!SLUG_RE.test(id)) throw httpErr(400, `非法出站节点 id: "${id}"`)
          const b = asRecord(await readJson<unknown>()), rawToken = optStr(b.token, 'token'), vaultKey = `a2a:peer:${id}`
          const secretRefId = rawToken ? vaultKey : (optStr(b.secretRefId, 'secretRefId') || deps.envoyStore.getPeer(id)?.secretRefId || vaultKey)
          const peer = parse400(() => OutboundPeerRefSchema.parse({
            id, name: b.name, cardUrl: b.cardUrl, envoyUrl: b.envoyUrl, secretRefId,
            ...(b.allowPrivateHost !== undefined ? { allowPrivateHost: b.allowPrivateHost } : {}),
            ...(b.lastDiscoveredAt !== undefined ? { lastDiscoveredAt: b.lastDiscoveredAt } : {}),
            ...(b.cardSummary !== undefined ? { cardSummary: b.cardSummary } : {}),
          }))
          if (rawToken) deps.vault.set(vaultKey, rawToken)
          deps.envoyStore.upsertPeer(peer)
          sendJson(200, { peer, peers: deps.envoyStore.listPeers() }); return true
        }
        if (method === 'DELETE') {
          const existing = deps.envoyStore.getPeer(id)
          if (!deps.envoyStore.deletePeer(id)) throw httpErr(404, `未找到出站节点: ${id}`)
          if (existing?.secretRefId === `a2a:peer:${id}`) deps.vault.delete(existing.secretRefId)
          sendJson(200, { ok: true, peers: deps.envoyStore.listPeers() }); return true
        }
      }
      if (method === 'POST' && path === '/api/agent-pack/export') {
        const b = asRecord(await readJson<unknown>()), name = optStr(b.name, 'name')
        if (!name) throw httpErr(400, '缺少能力包名称 name')
        for (const k of ['skills', 'workflows', 'deposits'] as const) if (b[k] !== undefined && !Array.isArray(b[k])) throw httpErr(400, `${k} 必须为数组`)
        const workflows = b.workflows !== undefined
          ? (b.workflows as WorkflowRecipeInput[])
          : deps.workflows.listRecipes().filter(r => !r.builtin && r.enabled !== false).map(({ builtin: _b, overridden: _o, filePath: _f, ...rest }) => rest)
        const allowedPublicTopics = b.allowedPublicTopics !== undefined ? optStrArr(b.allowedPublicTopics, 'allowedPublicTopics') : ['public:*']
        const pack = await exportAgentPack({
          name, workflows, memoryDir: deps.host.memoryDir, allowedPublicTopics, vaultValues: deps.getVaultSecrets(), now,
          ...(b.description !== undefined ? { description: optStr(b.description, 'description') } : {}),
          ...(b.personaDraft !== undefined ? { personaDraft: asRecord(b.personaDraft, 'personaDraft') as { slug: string; content: string } } : {}),
          ...(b.skills !== undefined ? { skills: b.skills as Array<{ slug: string; content: string }> } : {}),
          ...(b.deposits !== undefined ? { deposits: b.deposits as Array<{ slug: string; depositMd: string }> } : {}),
        }).catch(err => { throw httpErr(400, err instanceof Error ? err.message : String(err)) })
        appendM0('agent_pack.exported', { name: pack.name, integrityDigest: pack.integrityDigest, skillsCount: pack.skills.length, workflowsCount: pack.workflows.length, depositsCount: pack.deposits.length, publicMemoriesCount: pack.publicMemories.length })
        sendJson(200, { pack, summary: summarizePack(pack) }); return true
      }
      if (method === 'POST' && path === '/api/agent-pack/import') {
        const b = asRecord(await readJson<unknown>())
        if (b.pack === undefined) throw httpErr(400, '缺少 pack 字段')
        if (!(optBool(b.dryRun, 'dryRun') === false && optBool(b.confirm, 'confirm') === true)) {
          sendJson(200, { ok: true, preview: true, summary: summarizePack(verifyPackPreview(b.pack)) }); return true
        }
        if (!hasHumanReveal(req.headers)) { sendJson(403, { error: '确认导入能力包缺少人工确认头 X-DSH-Human-Reveal' }); return true }
        verifyPackPreview(b.pack)
        const report = await importAgentPack(b.pack, {
          stateDir: deps.stateDir, store: deps.host.store, workflows: deps.workflows.wfStore, skills: deps.skills,
          ...(deps.modules ? { modules: deps.modules } : {}), memory: deps.host.memory, appender: deps.host.appender, now,
        }).catch(err => { throw httpErr(400, err instanceof Error ? err.message : String(err)) })
        appendM0('agent_pack.imported', { name: report.name, integrityDigest: report.integrityDigest, importedSkills: report.importedSkills.length, importedWorkflows: report.importedWorkflows.length, importedDeposits: report.importedDeposits.length, importedMemories: report.importedMemories })
        sendJson(200, { ok: true, preview: false, report }); return true
      }
      return false
    } catch (err) {
      sendCaught(sendJson, err)
      return true
    }
  }
}
