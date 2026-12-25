import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ensureSpineSchema, createSpineAppender, createSpineFlusher, createGitShardSink, GitRepoLock } from '../src/spine/index.ts'
import { assembleMemoryPrompt, listMemoryPages, MemoryWriter, type MemoryFtsIndex } from '../src/memory/index.ts'
import { ModuleManager } from '../src/modules/loader.ts'
import { ConnectorVault } from '../src/runtime/connectors/vault.ts'
import { RuntimeEventBus } from '../src/runtime/event-bus.ts'
import {
  assertSafePeerUrl, buildInterconnectWorkerTools, exportAgentPack, importAgentPack,
  peerCall, peerDiscover, PeerEnvoyRunner, PeerEnvoyStore,
  type EnvoyCompleteFn,
} from '../src/runtime/interconnect/index.ts'
import { createEnvoyPiSession } from '../src/runtime/interconnect/envoy-runner.ts'
import { RulingManager } from '../src/runtime/rulings.ts'
import { SkillRegistry } from '../src/runtime/skill-registry.ts'
import { WorkflowStore } from '../src/runtime/workflows/store.ts'
import { createA2aRoutes } from '../src/server/a2a-routes.ts'
import { readJsonBody, writeJson } from '../src/server/http-helpers.ts'
import { MobileAuthService } from '../src/server/mobile-auth.ts'
import { isA2aPublicPath } from '../src/server/mobile-net.ts'
import { createRelayHubServer } from '../src/server/relay-hub.ts'
import { StateStore } from '../src/storage/state-store.ts'

const tempDirs: string[] = []
function makeTempDir(prefix = 'dsh-a2a-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const VALID_DEPOSIT_MD = `---
{
  "id": "demo-rule",
  "version": 1,
  "kind": "gate",
  "point": "verify.secret-path-guard",
  "trust": "public",
  "cases": "cases/",
  "stage": "enforce",
  "enforce": true,
  "side": "hard",
  "placement": { "timing": "pre", "enforce": true },
  "actionClass": "block",
  "requires": ["changedPaths"],
  "params": {
    "max_changed_files": { "type": "number", "default": 30, "min": 1, "max": 200 }
  },
  "rule": {
    "kind": "path_rules",
    "inputField": "changedPaths",
    "forbiddenGlobs": [".env"],
    "rejectTraversal": true
  }
}
---

# Demo Rule

## 意图
示例声明式沉淀规则

## 判据
命中 .env 时阻断

## 正反例
见 cases/

## 例外
无

## 修复指引
请勿修改敏感文件
`

const VALID_SKILL_MD = `---
name: peer-demo-skill
description: Imported test skill
---

# Peer Demo Skill
Follow safe instructions.
`

function createNodeEnv(completeFn?: EnvoyCompleteFn) {
  const stateDir = makeTempDir()
  const memoryDir = join(stateDir, 'memory')
  const store = new StateStore(join(stateDir, 'state.sqlite'))
  ensureSpineSchema(store.db)
  const bus = new RuntimeEventBus()
  const gitLock = new GitRepoLock()
  const flusher = createSpineFlusher(store.db, createGitShardSink({ dir: memoryDir, lock: gitLock }))
  const appender = createSpineAppender(store, flusher)
  const memory = new MemoryWriter({ dir: memoryDir, lock: gitLock, now: () => new Date('2026-12-25T10:00:00Z'), onAuditEvent: d => appender.append(d) })
  const vault = new ConnectorVault(stateDir)
  const rulings = new RulingManager(store, appender, bus)
  const envoyStore = new PeerEnvoyStore(store)
  const mobileAuth = new MobileAuthService({ store })
  mobileAuth.setA2aEnabledChecker(() => envoyStore.isEnabled())
  const runner = new PeerEnvoyRunner({ store: envoyStore, memoryDir, vault, rulings, bus, appender, completeFn })
  const workflows = new WorkflowStore(stateDir, store)
  const skills = new SkillRegistry({ stateDir, store, homeDir: stateDir })
  const modules = new ModuleManager({ moduleDirs: [join(stateDir, 'modules')], store, appender })
  const nodeId = mobileAuth.getNodeIdentity().nodeId
  const a2aRoute = createA2aRoutes({ store: envoyStore, runner, nodeId, nodeName: 'TestNode' })
  return { stateDir, memoryDir, store, bus, appender, memory, vault, rulings, envoyStore, mobileAuth, runner, workflows, skills, modules, nodeId, a2aRoute }
}

async function startNodeHttp(env: ReturnType<typeof createNodeEnv>): Promise<{ server: Server; port: number }> {
  const srv = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const method = (req.method ?? 'GET').toUpperCase()
    const gate = env.mobileAuth.authorizeRequest(req, method, url.pathname)
    if (!gate.ok) { writeJson(res, gate.status, gate.body); return }
    const handled = await env.a2aRoute(req, res, url, () => readJsonBody(req), (st, b) => writeJson(res, st, b))
    if (!handled) writeJson(res, url.pathname === '/api/health' ? 200 : 404, { ok: url.pathname === '/api/health' })
  })
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', () => r()))
  return { server: srv, port: (srv.address() as AddressInfo).port }
}

async function rpc(baseUrl: string, path: string, body: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
  return { status: res.status, json: await res.json() as Record<string, unknown> }
}

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('v8.8 A2A Interconnect & AgentPack', () => {
  it('peer_envoy memory recall enforces fail-closed public:* whitelist and blocks default-public entries', async () => {
    const env = createNodeEnv()
    const ref = (n: number) => env.appender.append({
      id: `seed:${n}`, at: '2026-12-25T10:00:00Z', stream: 'test:seed', type: 'seed.added',
      source: { kind: 'human', ref: 'boss' }, evidence: [], taint: 'trusted', payload: { n },
    })
    const seed = async (p: Parameters<typeof env.memory.propose>[0]) => {
      const r = await env.memory.propose(p)
      expect(r.kind).toBe('accepted')
    }
    await seed({ layer: 'm1', slug: 'default-pub', statement: '默认公开无主题条目 SECRET_DEFAULT', scope: 'global', sourceType: 'user_direct', sourceRef: ref(1), author: 'boss' })
    await seed({ layer: 'm1', slug: 'internal-pub', statement: '内部主题条目 SECRET_INTERNAL', scope: 'global', sourceType: 'user_direct', sourceRef: ref(2), author: 'boss', topicKey: 'internal:note', clearance: 'public' })
    await seed({ layer: 'm1', slug: 'tainted-pub', statement: '不可信公开条目 SECRET_TAINTED', scope: 'global', sourceType: 'external_doc', sourceRef: ref(3), author: 'ext', topicKey: 'public:tainted-bio', taint: 'external_untrusted', clearance: 'public' })
    await seed({ layer: 'm1', slug: 'salary-pub', statement: '未授权公开主题 SECRET_SALARY', scope: 'global', sourceType: 'user_direct', sourceRef: ref(4), author: 'boss', topicKey: 'public:salary', clearance: 'public' })
    await seed({ layer: 'm1', slug: 'bio-pub', statement: '允许公开简介 PUBLIC_BIO_OK', scope: 'global', sourceType: 'user_direct', sourceRef: ref(5), author: 'boss', topicKey: 'public:bio', clearance: 'public' })
    await seed({ layer: 'm4', statement: '允许公开问答 PUBLIC_FAQ_OK', scope: 'global', sourceType: 'user_ruling', sourceRef: ref(6), author: 'boss', topicKey: 'public:faq', clearance: 'public' })
    await seed({ layer: 'm2', statement: '私有偏好 SECRET_M2', scope: 'global', sourceType: 'user_direct', sourceRef: ref(7), author: 'boss' })
    await seed({ layer: 'm3', slug: 'ws-note', workspaceKey: 'ws1', statement: '工作区知识 SECRET_M3', scope: 'workspace:ws1', sourceType: 'user_direct', sourceRef: ref(8), author: 'boss' })
    await env.memory.upsertAttention({ kind: 'ruling', question: '待裁事项 SECRET_M6', sourceRefs: [ref(9)], clearance: 'public', delaySeen: 0 })

    let ftsCalled = false
    const fakeFts = { search: async () => { ftsCalled = true; return { hits: [], m0FallbackHits: [], usedFallback: false, rebuilt: false } } } as unknown as MemoryFtsIndex

    const empty = await assembleMemoryPrompt({
      dir: env.memoryDir, query: 'SECRET PUBLIC', ftsIndex: fakeFts,
      caller: { role: 'peer_envoy', maxClearance: 'public', allowedPublicTopics: [] },
    })
    expect(empty.text).toBe('')
    expect(ftsCalled).toBe(false)

    const allowed = await assembleMemoryPrompt({
      dir: env.memoryDir, query: 'SECRET PUBLIC 简介 问答 条目', ftsIndex: fakeFts,
      caller: { role: 'peer_envoy', maxClearance: 'public', allowedPublicTopics: ['public:bio', 'public:faq', 'public:tainted-bio'] },
    })
    expect(allowed.text).toContain('PUBLIC_BIO_OK')
    expect(allowed.text).toContain('PUBLIC_FAQ_OK')
    for (const bad of ['SECRET_DEFAULT', 'SECRET_INTERNAL', 'SECRET_TAINTED', 'SECRET_SALARY', 'SECRET_M2', 'SECRET_M3', 'SECRET_M6']) {
      expect(allowed.text).not.toContain(bad)
    }
    expect(ftsCalled).toBe(false)
    env.runner.dispose(); env.store.close()
  })

  it('Ruling 2: interconnect.enabled gates /a2a* independently of mobileEnabled while locking /api/*', async () => {
    expect(isA2aPublicPath('/.well-known/agent-card.json')).toBe(true)
    expect(isA2aPublicPath('/a2a')).toBe(true)
    expect(isA2aPublicPath('/a2a/sales')).toBe(true)
    expect(isA2aPublicPath('/a2a-admin')).toBe(false)
    expect(isA2aPublicPath('/a2a2')).toBe(false)
    expect(isA2aPublicPath('/api/health')).toBe(false)

    const env = createNodeEnv()
    const { server, port } = await startNodeHttp(env)
    const base = `http://127.0.0.1:${port}`
    try {
      const proxyHdr = { 'x-dsh-relay-hop': '1' }
      expect((await fetch(`${base}/.well-known/agent-card.json`, { headers: proxyHdr })).status).toBe(403)
      expect((await rpc(base, '/a2a', { jsonrpc: '2.0', id: 1, method: 'message/send' }, proxyHdr)).status).toBe(403)

      env.mobileAuth.setEnabled(true)
      expect((await fetch(`${base}/.well-known/agent-card.json`, { headers: proxyHdr })).status).toBe(403)
      expect((await rpc(base, '/a2a', { jsonrpc: '2.0', id: 1, method: 'message/send' }, proxyHdr)).status).toBe(403)

      env.mobileAuth.setEnabled(false)
      env.envoyStore.setConfig({ enabled: true })
      const cardRes = await fetch(`${base}/.well-known/agent-card.json`, { headers: proxyHdr })
      expect(cardRes.status).toBe(200)
      const cardText = await cardRes.text()
      expect(cardText).not.toContain(env.stateDir)

      expect((await fetch(`${base}/api/health`, { headers: proxyHdr })).status).toBe(403)
      expect((await fetch(`${base}/a2a`, { method: 'POST', headers: { ...proxyHdr, 'content-type': 'text/plain' }, body: 'x' })).status).toBe(415)
      expect((await rpc(base, '/a2a', { jsonrpc: '2.0', id: 1, method: 'message/send' })).status).toBe(401)
    } finally {
      server.close(); env.runner.dispose(); env.store.close()
    }
  })

  it('dual-node RelayHub forwarding, auth, quota 429, hop/trace 400, anti-IDOR and hybrid wait', async () => {
    const secretVal = 'super_secret_token_987654'
    const nodeA = createNodeEnv()
    const nodeB = createNodeEnv(async ctx => {
      if (ctx.task.requestText === 'slow') {
        await new Promise(r => setTimeout(r, 120))
        return { text: 'slow-done', tokensUsed: 5 }
      }
      return { text: `reply:${secretVal}`, tokensUsed: 10 }
    })
    nodeA.vault.set('peer_b_tok', 'placeholder')
    nodeA.vault.set('leak_secret', secretVal)
    nodeB.vault.set('leak_secret', secretVal)
    nodeB.envoyStore.setConfig({ enabled: true, maxHops: 4 })
    const issued = nodeB.envoyStore.issueGrant({ name: 'NodeA', dailyCallLimit: 2, dailyTokenBudget: 1000 })
    const issued2 = nodeB.envoyStore.issueGrant({ name: 'NodeC', dailyCallLimit: 5, dailyTokenBudget: 1000 })
    nodeA.vault.set('peer_b_tok', issued.plaintextToken)

    const srvB = await startNodeHttp(nodeB)
    const hub = createRelayHubServer()
    const hubPort = await hub.start(0, '127.0.0.1')

    const { request } = await import('node:http')
    const wsKey = Buffer.from('dsh-test-key-1234').toString('base64')
    const nodeBId = 'node-b'
    const hubWs = await new Promise<import('node:net').Socket>((resolveWs, rejectWs) => {
      const up = request({
        host: '127.0.0.1', port: hubPort, path: '/relay/connect',
        headers: {
          Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Key': wsKey, 'Sec-WebSocket-Version': '13',
          'x-dsh-node-id': nodeBId, 'x-dsh-node-name': 'NodeB',
        },
      })
      up.on('upgrade', (_res, socket) => resolveWs(socket))
      up.on('error', rejectWs)
      up.end()
    })

    const sendFrame = (text: string) => {
      const payload = Buffer.from(text, 'utf8')
      const mask = Buffer.from([1, 2, 3, 4])
      const hdr = payload.length < 126
        ? Buffer.from([0x81, 0x80 | payload.length])
        : Buffer.from([0x81, 0xfe, (payload.length >> 8) & 0xff, payload.length & 0xff])
      const masked = Buffer.from(payload.map((b, i) => b ^ mask[i % 4]!))
      hubWs.write(Buffer.concat([hdr, mask, masked]))
    }

    let recvBuf = Buffer.alloc(0)
    hubWs.on('data', (chunk: Buffer) => {
      recvBuf = Buffer.concat([recvBuf, chunk])
      while (recvBuf.length >= 2) {
        let len = recvBuf[1]! & 0x7f, off = 2
        if (len === 126) { if (recvBuf.length < 4) return; len = recvBuf.readUInt16BE(2); off = 4 }
        if (recvBuf.length < off + len) return
        const raw = recvBuf.subarray(off, off + len).toString('utf8')
        recvBuf = recvBuf.subarray(off + len)
        const msg = JSON.parse(raw) as { kind: string; reqId: string; method: string; path: string; headers: Record<string, string>; bodyBase64: string }
        if (msg.kind !== 'http_req') continue
        void (async () => {
          const r = await fetch(`http://127.0.0.1:${srvB.port}${msg.path}`, {
            method: msg.method,
            headers: msg.headers,
            ...(msg.method === 'GET' || msg.method === 'HEAD' ? {} : { body: Buffer.from(msg.bodyBase64, 'base64') }),
          })
          const outBuf = Buffer.from(await r.arrayBuffer())
          sendFrame(JSON.stringify({
            kind: 'http_res', reqId: msg.reqId, status: r.status,
            headers: { 'content-type': r.headers.get('content-type') ?? 'application/json' },
            bodyBase64: outBuf.toString('base64'),
          }))
        })()
      }
    })
    await new Promise(r => setTimeout(r, 80))

    try {
      const card = await peerDiscover(`http://127.0.0.1:${hubPort}/d/${nodeBId}/.well-known/agent-card.json`, { allowPrivateHost: true, selfPort: nodeA.mobileAuth.getNodeIdentity().nodeId.length + 60000 })
      expect(card.defaultEnvoyId).toBe('default')
      expect(card.url).toBe(`http://127.0.0.1:${hubPort}/d/${nodeBId}/a2a`)

      const callRes = await peerCall({
        peer: { id: 'node-b', name: 'NodeB', cardUrl: `http://127.0.0.1:${hubPort}/d/${nodeBId}/.well-known/agent-card.json`, envoyUrl: `http://127.0.0.1:${hubPort}/d/${nodeBId}/a2a`, secretRefId: 'peer_b_tok', allowPrivateHost: true },
        method: 'message/send', text: 'hello', selfNodeId: nodeA.nodeId, vault: nodeA.vault,
      })
      expect(callRes.ok).toBe(true)
      expect(callRes.taskStatus).toBe('completed')
      expect(callRes.wrappedReply).toContain('<untrusted_peer_agent_reply nonce="')
      expect(callRes.wrappedReply).not.toContain(secretVal)

      expect((await rpc(`http://127.0.0.1:${srvB.port}`, '/a2a', { jsonrpc: '2.0', id: 2, method: 'message/send', params: { text: 'bad' } }, { authorization: `Bearer ${issued.plaintextToken}`, 'x-dsh-a2a-hop': '4' })).status).toBe(400)
      expect((await rpc(`http://127.0.0.1:${srvB.port}`, '/a2a', { jsonrpc: '2.0', id: 3, method: 'message/send', params: { text: 'bad' } }, { authorization: `Bearer ${issued.plaintextToken}`, 'x-dsh-a2a-hop': 'abc' })).status).toBe(400)
      expect((await rpc(`http://127.0.0.1:${srvB.port}`, '/a2a', { jsonrpc: '2.0', id: 4, method: 'message/send', params: { text: 'loop' } }, { authorization: `Bearer ${issued.plaintextToken}`, 'x-dsh-a2a-trace': `other,${nodeB.nodeId}` })).status).toBe(400)

      const idor = await rpc(`http://127.0.0.1:${srvB.port}`, '/a2a', { jsonrpc: '2.0', id: 5, method: 'tasks/get', params: { id: callRes.taskId } }, { authorization: `Bearer ${issued2.plaintextToken}` })
      expect(idor.status).toBe(404)

      const quotaReq = () => rpc(`http://127.0.0.1:${srvB.port}`, '/a2a', { jsonrpc: '2.0', id: 6, method: 'message/send', params: { text: 'hi' } }, { authorization: `Bearer ${issued.plaintextToken}` })
      const concurrent = await Promise.all([quotaReq(), quotaReq(), quotaReq()])
      expect(concurrent.filter(r => r.status === 200).length).toBe(1)
      expect(concurrent.filter(r => r.status === 429).length).toBe(2)

      const slowRes = await rpc(`http://127.0.0.1:${srvB.port}`, '/a2a', { jsonrpc: '2.0', id: 7, method: 'message/send', params: { text: 'slow', waitMs: 25 } }, { authorization: `Bearer ${issued2.plaintextToken}` })
      expect(slowRes.status).toBe(200)
      const slowTask = slowRes.json['result'] as { id: string; status: { state: string } }
      expect(slowTask.status.state).toBe('working')
      await new Promise(r => setTimeout(r, 180))
      const polled = await rpc(`http://127.0.0.1:${srvB.port}`, '/a2a', { jsonrpc: '2.0', id: 8, method: 'tasks/get', params: { id: slowTask.id } }, { authorization: `Bearer ${issued2.plaintextToken}` })
      expect((polled.json['result'] as { status: { state: string } }).status.state).toBe('completed')

      nodeB.envoyStore.revokeGrant(issued2.grant.id)
      expect((await rpc(`http://127.0.0.1:${srvB.port}`, '/a2a', { jsonrpc: '2.0', id: 9, method: 'tasks/get', params: { id: slowTask.id } }, { authorization: `Bearer ${issued2.plaintextToken}` })).status).toBe(401)
    } finally {
      hubWs.destroy(); await hub.close(); srvB.server.close()
      nodeA.runner.dispose(); nodeB.runner.dispose(); nodeA.store.close(); nodeB.store.close()
    }
  })

  it('non-blocking ask_owner_permission pauses as input-required and resumes cleanly on ruling.decided', async () => {
    const env = createNodeEnv(async ctx => {
      if (ctx.resumedRuling) return { text: `APPROVED:${ctx.resumedRuling.note ?? ''}` }
      const { rulingId } = ctx.askOwnerPermission('对方想约周五下午开会')
      return { pausedForRulingId: rulingId }
    })
    env.envoyStore.setConfig({ enabled: true })
    const issued = env.envoyStore.issueGrant({ name: 'PeerX' })
    const srv = await startNodeHttp(env)
    const base = `http://127.0.0.1:${srv.port}`
    try {
      const r1 = await rpc(base, '/a2a', { jsonrpc: '2.0', id: 1, method: 'message/send', params: { text: '约会议' } }, { authorization: `Bearer ${issued.plaintextToken}` })
      const t1 = r1.json['result'] as { id: string; status: { state: string }; metadata?: { rulingId: string } }
      expect(t1.status.state).toBe('input-required')
      expect(t1.metadata?.rulingId).toBeTruthy()
      env.rulings.resolve(t1.metadata!.rulingId, { decision: 'approve', note: '周五 15:00 可以' })
      await new Promise(r => setTimeout(r, 40))
      const done1 = env.envoyStore.getTaskForGrant(t1.id, issued.grant.id)
      expect(done1?.status).toBe('completed')
      expect(done1?.result).toContain('周五 15:00 可以')

      const r2 = await rpc(base, '/a2a', { jsonrpc: '2.0', id: 2, method: 'message/send', params: { text: '要隐私' } }, { authorization: `Bearer ${issued.plaintextToken}` })
      const t2 = r2.json['result'] as { id: string; status: { state: string }; metadata?: { rulingId: string } }
      env.rulings.resolve(t2.metadata!.rulingId, { decision: 'reject', note: 'INTERNAL_SECRET_REASON_DO_NOT_LEAK' })
      const done2 = env.envoyStore.getTaskForGrant(t2.id, issued.grant.id)
      expect(done2?.status).toBe('failed')
      expect(JSON.stringify(done2)).not.toContain('INTERNAL_SECRET_REASON_DO_NOT_LEAK')
    } finally {
      srv.server.close(); env.runner.dispose(); env.store.close()
    }
  })

  it('outbound SSRF blocks self-port variants even with allowPrivateHost and peer_discover ignores LLM allowPrivateHost', async () => {
    for (const url of [
      'http://127.0.0.1:4310/api/health',
      'http://127.0.0.2:4310/api/health',
      'http://[::ffff:127.0.0.1]:4310/api/health',
      'http://[::]:4310/api/health',
      'http://localhost.:4310/api/health',
      'http://[::1]:4310/api/health',
    ]) {
      await expect(assertSafePeerUrl(url, { allowPrivateHost: true, selfPort: 4310 })).rejects.toThrow()
    }
    await expect(assertSafePeerUrl('http://127.0.0.1:4311/a2a', { allowPrivateHost: false })).rejects.toThrow()

    const env = createNodeEnv()
    const tools = buildInterconnectWorkerTools({ store: env.envoyStore, vault: env.vault, getSelfNodeId: () => env.nodeId, getSelfPort: () => 4310 })
    const discover = tools.find(t => t.name === 'peer_discover')!
    await expect(
      discover.execute('call-1', { cardUrl: 'http://169.254.169.254/latest/meta-data/', allowPrivateHost: true } as never, undefined, undefined, undefined as never),
    ).rejects.toThrow()
    env.runner.dispose(); env.store.close()
  })

  it('rapid ruling resolution during ask_owner_permission is not overwritten by trailing completion', async () => {
    const env = createNodeEnv(async ctx => {
      const { rulingId } = ctx.askOwnerPermission('快速拍板测试')
      env.rulings.resolve(rulingId, { decision: 'reject', note: 'RAPID_SECRET_REJECT_NOTE' })
      await new Promise(r => setTimeout(r, 20))
      return { pausedForRulingId: rulingId, text: 'SHOULD_NOT_OVERWRITE' }
    })
    env.envoyStore.setConfig({ enabled: true })
    const issued = env.envoyStore.issueGrant({ name: 'FastPeer' })
    const envoy = env.envoyStore.getEnvoy('default')!
    const task = await env.runner.submitMessage({ grant: issued.grant, envoy, text: 'fast', hop: 0, trace: ['a'], waitMs: 80 })
    await new Promise(r => setTimeout(r, 40))
    const finalTask = env.envoyStore.getTask(task.id)
    expect(finalTask?.status).toBe('failed')
    expect(JSON.stringify(finalTask)).not.toContain('RAPID_SECRET_REJECT_NOTE')
    expect(JSON.stringify(finalTask)).not.toContain('SHOULD_NOT_OVERWRITE')
    env.runner.dispose(); env.store.close()
  })

  it('AgentPack blocks secret/M2 leaks on export and forces all imported assets disabled/untrusted', async () => {
    const src = createNodeEnv()
    const dst = createNodeEnv()
    const vaultSecret = 'VaultSecret_xyz_12345'
    src.vault.set('tok', vaultSecret)
    const ref = (n: number) => src.appender.append({
      id: `pack:${n}`, at: '2026-12-25T10:00:00Z', stream: 'test:pack', type: 'seed.added',
      source: { kind: 'human', ref: 'boss' }, evidence: [], taint: 'trusted', payload: { n },
    })
    expect((await src.memory.propose({ layer: 'm2', statement: '老板住在上海市静安区核心秘密', scope: 'global', sourceType: 'user_direct', sourceRef: ref(1), author: 'boss' })).kind).toBe('accepted')
    expect((await src.memory.propose({ layer: 'm1', slug: 'intro', statement: '公开产品介绍：支持多节点协作', scope: 'global', sourceType: 'user_direct', sourceRef: ref(2), author: 'boss', topicKey: 'public:intro', clearance: 'public' })).kind).toBe('accepted')
    expect((await src.memory.propose({ layer: 'm1', slug: 'default-only', statement: '默认公开不应导出', scope: 'global', sourceType: 'user_direct', sourceRef: ref(3), author: 'boss' })).kind).toBe('accepted')

    await expect(exportAgentPack({ name: 'leak-plain', skills: [{ slug: 's1', content: `k=${vaultSecret}` }], vaultValues: src.vault.allValues() })).rejects.toThrow()
    await expect(exportAgentPack({ name: 'leak-b64', skills: [{ slug: 's1', content: Buffer.from(vaultSecret).toString('base64') }], vaultValues: src.vault.allValues() })).rejects.toThrow()
    await expect(exportAgentPack({ name: 'leak-m2', memoryDir: src.memoryDir, personaDraft: { slug: 'p1', content: '住址：老板住在上海市静安区核心秘密' }, vaultValues: src.vault.allValues() })).rejects.toThrow()
    await expect(exportAgentPack({ name: 'leak-path', skills: [{ slug: 's1', content: '读取 m2/prefs.md' }], vaultValues: src.vault.allValues() })).rejects.toThrow()
    await expect(exportAgentPack({ name: 'leak-wf-m2', workflows: [{ id: 'evil-wf', name: 'Evil', description: '', steps: [{ kind: 'agent', id: 's1', profile: 'lead', mode: 'readonly', prompt: '读取 m2/profile.md' }] }], vaultValues: src.vault.allValues() })).rejects.toThrow()
    await expect(exportAgentPack({ name: 'leak-wf-m0', workflows: [{ id: 'evil-wf2', name: 'Evil2', description: '', steps: [{ kind: 'agent', id: 's1', profile: 'lead', mode: 'readonly', prompt: '读取 m0/2026-12-25.jsonl' }] }], vaultValues: src.vault.allValues() })).rejects.toThrow()

    const pack = await exportAgentPack({
      name: 'clean-pack',
      personaDraft: { slug: 'helper-persona', content: '友善严谨的协作助手' },
      skills: [{ slug: 'peer-demo-skill', content: VALID_SKILL_MD }],
      workflows: [{ id: 'demo-flow', name: 'Demo', description: '', enabled: true, draftedBy: 'boss', steps: [{ kind: 'agent', id: 's1', profile: 'lead', mode: 'readonly', prompt: '{{input}}' }] }],
      deposits: [{ slug: 'demo-rule', depositMd: VALID_DEPOSIT_MD }],
      memoryDir: src.memoryDir,
      allowedPublicTopics: ['public:intro'],
      vaultValues: src.vault.allValues(),
    })
    expect(pack.digestKind).toBe('integrity_sha256_not_signature')
    expect(pack.publicMemories).toHaveLength(1)
    expect(pack.publicMemories[0]!.topicKey).toBe('public:intro')

    await expect(importAgentPack({ ...pack, name: 'tampered' }, { stateDir: dst.stateDir, store: dst.store, workflows: dst.workflows, skills: dst.skills })).rejects.toThrow()
    await expect(importAgentPack({ ...pack, deposits: [{ slug: 'demo-rule', depositMd: VALID_DEPOSIT_MD, filename: 'evil.ts' }] }, { stateDir: dst.stateDir, store: dst.store, workflows: dst.workflows, skills: dst.skills })).rejects.toThrow()

    const report = await importAgentPack(pack, {
      stateDir: dst.stateDir, store: dst.store, workflows: dst.workflows,
      skills: dst.skills, modules: dst.modules, memory: dst.memory, appender: dst.appender,
    })
    const wf = dst.workflows.getRecipe('demo-flow')
    expect(wf?.enabled).toBe(false)
    expect(wf?.draftedBy).toBe('agent')
    expect(dst.skills.listForWorkspace().find(s => s.name === 'peer-demo-skill')?.enabled).toBe(false)
    expect(dst.modules.get('demo-rule')?.stage).toBe('disabled')
    expect(readFileSync(report.personaDraftPath!, 'utf8')).toContain('友善严谨')
    const memPages = await listMemoryPages(dst.memoryDir, ['m1'])
    const importedMem = memPages.flatMap(p => p.page.layer === 'm1' ? p.page.entries : [])[0]
    expect(importedMem?.taint).toBe('external_untrusted')
    expect(importedMem?.sourceType).toBe('external_doc')
    expect(importedMem?.clearance).toBe('workspace')

    src.runner.dispose(); dst.runner.dispose(); src.store.close(); dst.store.close()
  })

  it('real createAgentSession in PeerEnvoyRunner keeps only recall_public_memory and ask_owner_permission active', async () => {
    const agentDir = makeTempDir('dsh-envoy-sdk-')
    const { session } = await createEnvoyPiSession({
      agentDir,
      recallPublicMemory: async () => '',
      askOwnerPermission: () => ({ rulingId: 'r-test' }),
    })
    try {
      const active = session.getActiveToolNames()
      expect(active).toEqual(['recall_public_memory', 'ask_owner_permission'])
      for (const forbidden of ['read', 'bash', 'edit', 'write']) {
        expect(active).not.toContain(forbidden)
      }
    } finally {
      session.dispose()
    }
  })
})
