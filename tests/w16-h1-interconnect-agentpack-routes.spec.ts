import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { listMemoryPages } from '../src/memory/index.ts'
import { buildInterconnectSecretaryTools } from '../src/runtime/interconnect/index.ts'
import { createBackendApp, type BackendApp } from '../src/server/app.ts'

const tempDirs: string[] = []
const apps: BackendApp[] = []

function makeTemp(prefix = 'dsh-w16-h1-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (apps.length) await apps.pop()!.close().catch(() => undefined)
  while (tempDirs.length) {
    try { rmSync(tempDirs.pop()!, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

function sendHttp(opts: {
  readonly port: number
  readonly method: string
  readonly path: string
  readonly headers?: Record<string, string>
  readonly rawBody?: string
  readonly body?: unknown
}): Promise<{ readonly status: number; readonly json: Record<string, unknown>; readonly text: string }> {
  return new Promise((resolve, reject) => {
    const raw = opts.rawBody ?? (opts.body !== undefined ? JSON.stringify(opts.body) : undefined)
    const req = httpRequest({
      hostname: '127.0.0.1',
      port: opts.port,
      method: opts.method,
      path: opts.path,
      headers: {
        ...(raw !== undefined ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(raw).toString() } : {}),
        ...(opts.headers ?? {}),
      },
    }, res => {
      let data = ''
      res.on('data', chunk => { data += chunk.toString('utf8') })
      res.on('end', () => {
        let json: Record<string, unknown> = {}
        try { json = JSON.parse(data) as Record<string, unknown> } catch { json = { raw: data } }
        resolve({ status: res.statusCode ?? 0, json, text: data })
      })
    })
    req.on('error', reject)
    if (raw !== undefined) req.write(raw)
    req.end()
  })
}

const VALID_SKILL_MD = `---
name: pack-demo-skill
description: Demo imported skill
---

# Pack Demo Skill
Keep things safe.
`

const VALID_DEPOSIT_MD = `---
{
  "id": "pack-demo-rule",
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

# Pack Demo Rule

## 意图
测试导入沉淀规则

## 判据
命中 .env 时阻断

## 正反例
见 cases/

## 例外
无

## 修复指引
不要修改敏感文件
`

function listM0ByType(app: BackendApp, type: string): Array<{ type: string; payload: Record<string, unknown> }> {
  const rows = app.host.store.db.prepare('SELECT value FROM event_spine ORDER BY seq ASC').all() as Array<{ value: string }>
  return rows
    .map(r => JSON.parse(r.value) as { type: string; payload: Record<string, unknown> })
    .filter(e => e.type === type)
}

async function bootApp(prefix: string) {
  const stateDir = makeTemp(prefix)
  const app = await createBackendApp({ stateDir, includeBuiltinDeposits: false, initialSettings: { workspaces: [] } })
  apps.push(app)
  const port = await app.start(0)
  return { app, port, stateDir }
}

describe('Wave 16 H1 interconnect & AgentPack loopback control routes', () => {
  it('blocks non-loopback and forwarded requests with 403 on all interconnect and agent-pack routes', async () => {
    const { app, port } = await bootApp('dsh-w16-h1-loopback-')
    app.envoyStore.setConfig({ enabled: true })
    app.mobileAuth.setEnabled(true)
    const pair = app.mobileAuth.startPairing(port)
    const claimed = app.mobileAuth.claimPairing({
      token: new URL(pair.pairUrl).searchParams.get('token') ?? '',
      pin: pair.pin,
      deviceName: 'Phone',
      clientIp: '203.0.113.9',
      userAgent: 'vitest',
    })
    expect(claimed.ok).toBe(true)
    const mobHeaders = {
      'x-forwarded-for': '203.0.113.9',
      authorization: `Bearer ${claimed.ok ? claimed.sessionToken : ''}`,
    }

    for (const req of [
      { method: 'GET', path: '/api/interconnect/overview' },
      { method: 'PATCH', path: '/api/interconnect/config', body: { enabled: false } },
      { method: 'PUT', path: '/api/interconnect/envoys/sales', body: { name: 'Sales' } },
      { method: 'POST', path: '/api/interconnect/grants', headers: { 'x-dsh-human-reveal': '1' }, body: { name: 'Peer' } },
      { method: 'PUT', path: '/api/interconnect/peers/peer-a', body: { name: 'A', cardUrl: 'https://a.example/.well-known/agent-card.json', envoyUrl: 'https://a.example/a2a' } },
      { method: 'POST', path: '/api/agent-pack/export', body: { name: 'p' } },
      { method: 'POST', path: '/api/agent-pack/import', body: { pack: {} } },
    ]) {
      const res = await sendHttp({ port, method: req.method, path: req.path, headers: { ...mobHeaders, ...(req.headers ?? {}) }, body: req.body })
      expect(res.status, `${req.method} ${req.path}`).toBe(403)
      expect(res.json.error).toBe('互联与能力包控制面仅限本机物理回环访问')
    }
  })

  it('manages config live flip, envoys, grants (human-reveal + zero-plaintext M0), peers (vault), and strict 400 validation', async () => {
    const { app, port } = await bootApp('dsh-w16-h1-ctrl-')

    const initCard = await sendHttp({ port, method: 'GET', path: '/.well-known/agent-card.json' })
    expect(initCard.status).toBe(404)

    const ov0 = await sendHttp({ port, method: 'GET', path: '/api/interconnect/overview' })
    expect(ov0.status).toBe(200)
    expect(ov0.json.agentCardUrl).toBe('/.well-known/agent-card.json')
    expect(Array.isArray(ov0.json.envoys)).toBe(true)

    expect((await sendHttp({ port, method: 'PATCH', path: '/api/interconnect/config', body: { maxHops: 99 } })).status).toBe(400)
    expect((await sendHttp({ port, method: 'PATCH', path: '/api/interconnect/config', body: { publicBaseUrl: 'not-a-url' } })).status).toBe(400)
    expect((await sendHttp({ port, method: 'PATCH', path: '/api/interconnect/config', rawBody: '{bad-json' })).status).toBe(400)
    expect((await sendHttp({ port, method: 'PATCH', path: '/api/interconnect/config', rawBody: '[]' })).status).toBe(400)
    expect((await sendHttp({ port, method: 'PUT', path: '/api/interconnect/envoys/%E0%A4%A', body: { name: 'Bad' } })).status).toBe(400)

    const onRes = await sendHttp({
      port, method: 'PATCH', path: '/api/interconnect/config',
      body: { enabled: true, nodeDisplayName: 'StudioNode', maxHops: 3 },
    })
    expect(onRes.status).toBe(200)
    expect((onRes.json.config as { enabled: boolean; nodeDisplayName: string }).enabled).toBe(true)
    expect(app.server.bindHost()).toBe('0.0.0.0')

    const onCard = await sendHttp({ port, method: 'GET', path: '/.well-known/agent-card.json' })
    expect(onCard.status).toBe(200)
    expect(onCard.json.name).toBe('StudioNode')

    const envoyRes = await sendHttp({
      port, method: 'PUT', path: '/api/interconnect/envoys/sales-bot',
      body: { name: '对外接待', description: '只回答公开问题', dailyCallLimit: 10 },
    })
    expect(envoyRes.status).toBe(200)

    const noConfirm = await sendHttp({
      port, method: 'POST', path: '/api/interconnect/grants',
      body: { name: 'Partner A', envoyId: 'sales-bot', allowedMemoryTopics: ['public:faq'] },
    })
    expect(noConfirm.status).toBe(403)
    expect(noConfirm.json.error).toBe('签发外交访问令牌缺少人工确认头 X-DSH-Human-Reveal')

    const issuedRes = await sendHttp({
      port, method: 'POST', path: '/api/interconnect/grants',
      headers: { 'x-dsh-human-reveal': '1' },
      body: { name: 'Partner A', envoyId: 'sales-bot', allowedMemoryTopics: ['public:faq'], dailyCallLimit: 5 },
    })
    expect(issuedRes.status).toBe(201)
    const plaintextToken = String(issuedRes.json.plaintextToken ?? '')
    const grant = issuedRes.json.grant as { id: string; envoyId: string; tokenMask: string; revoked: boolean }
    expect(plaintextToken.startsWith('dsh_a2a_')).toBe(true)

    const m0Issued = listM0ByType(app, 'interconnect.grant_issued')
    expect(m0Issued).toHaveLength(1)
    expect(m0Issued[0]!.payload).toEqual({ grantId: grant.id, envoyId: 'sales-bot', tokenMask: grant.tokenMask })
    expect(JSON.stringify(m0Issued)).not.toContain(plaintextToken)

    const ov1 = await sendHttp({ port, method: 'GET', path: '/api/interconnect/overview' })
    expect(ov1.text).not.toContain(plaintextToken)
    expect(ov1.text).not.toContain('tokenHash')

    const patchGrant = await sendHttp({ port, method: 'PATCH', path: `/api/interconnect/grants/${grant.id}`, body: { dailyCallLimit: 20 } })
    expect(patchGrant.status).toBe(200)
    expect((patchGrant.json.grant as { dailyCallLimit: number }).dailyCallLimit).toBe(20)

    const delGrant = await sendHttp({ port, method: 'DELETE', path: `/api/interconnect/grants/${grant.id}` })
    expect(delGrant.status).toBe(200)
    expect((delGrant.json.grant as { revoked: boolean }).revoked).toBe(true)

    const peerSecret = 'dsh_a2a_peer_secret_abc987654'
    const badPeer = await sendHttp({
      port, method: 'PUT', path: '/api/interconnect/peers/bad-peer',
      body: { name: 'Bad', cardUrl: 'invalid-url', envoyUrl: 'https://p.example/a2a', token: peerSecret },
    })
    expect(badPeer.status).toBe(400)
    expect(app.connectors.vault.has('a2a:peer:bad-peer')).toBe(false)

    const peerRes = await sendHttp({
      port, method: 'PUT', path: '/api/interconnect/peers/partner-b',
      body: {
        name: 'Partner B',
        cardUrl: 'https://partner.example/.well-known/agent-card.json',
        envoyUrl: 'https://partner.example/a2a',
        token: peerSecret,
      },
    })
    expect(peerRes.status).toBe(200)
    expect(peerRes.text).not.toContain(peerSecret)
    expect((peerRes.json.peer as { secretRefId: string }).secretRefId).toBe('a2a:peer:partner-b')
    expect(app.connectors.vault.get('a2a:peer:partner-b')).toBe(peerSecret)
    expect(JSON.stringify(app.envoyStore.listPeers())).not.toContain(peerSecret)

    expect((await sendHttp({ port, method: 'DELETE', path: '/api/interconnect/peers/partner-b' })).status).toBe(200)
    expect(app.connectors.vault.has('a2a:peer:partner-b')).toBe(false)
    expect((await sendHttp({ port, method: 'DELETE', path: '/api/interconnect/envoys/sales-bot' })).status).toBe(200)

    const offRes = await sendHttp({ port, method: 'PATCH', path: '/api/interconnect/config', body: { enabled: false } })
    expect(offRes.status).toBe(200)
    expect(app.server.bindHost()).toBe('127.0.0.1')
    expect((await sendHttp({ port, method: 'GET', path: '/.well-known/agent-card.json' })).status).toBe(404)
  })

  it('exports AgentPack with leak guards and imports via 2-step dryRun preview -> human-confirmed disabled apply', async () => {
    const src = await bootApp('dsh-w16-h1-pack-src-')
    const dst = await bootApp('dsh-w16-h1-pack-dst-')
    const vaultSecret = 'VaultSecret_W16_998877'
    src.app.connectors.vault.set('ext_key', vaultSecret)

    src.app.workflows.saveRecipe({
      id: 'team-sync',
      name: '团队同步',
      description: '自定义启用工作流',
      enabled: true,
      draftedBy: 'boss',
      steps: [{ kind: 'agent', id: 's1', profile: 'lead', mode: 'readonly', prompt: '{{input}}' }],
    })
    src.app.workflows.saveRecipe({
      id: 'disabled-flow',
      name: '停用工作流',
      description: '不应自动收集',
      enabled: false,
      draftedBy: 'boss',
      steps: [{ kind: 'agent', id: 's1', profile: 'lead', mode: 'readonly', prompt: '{{input}}' }],
    })

    const ref = (n: number) => src.app.host.appender.append({
      id: `w16-seed:${n}`, at: '2026-12-26T08:00:00Z', stream: 'test:seed', type: 'seed.added',
      source: { kind: 'human', ref: 'boss' }, evidence: [], taint: 'trusted', payload: { n },
    })
    await src.app.host.memory.propose({ layer: 'm1', slug: 'pub-intro', statement: '公开简介：可导出', scope: 'global', sourceType: 'user_direct', sourceRef: ref(1), author: 'boss', topicKey: 'public:intro', clearance: 'public' })
    await src.app.host.memory.propose({ layer: 'm1', slug: 'default-only', statement: '默认记忆不可导出', scope: 'global', sourceType: 'user_direct', sourceRef: ref(2), author: 'boss' })
    await src.app.host.memory.propose({ layer: 'm2', statement: '老板私人住址绝对保密内容', scope: 'global', sourceType: 'user_direct', sourceRef: ref(3), author: 'boss' })

    const leakRes = await sendHttp({
      port: src.port, method: 'POST', path: '/api/agent-pack/export',
      body: { name: 'leak-pack', skills: [{ slug: 'bad-sk', content: `token=${vaultSecret}` }] },
    })
    expect(leakRes.status).toBe(400)

    const expRes = await sendHttp({
      port: src.port, method: 'POST', path: '/api/agent-pack/export',
      body: {
        name: 'studio-pack',
        description: 'Wave 16 测试能力包',
        personaDraft: { slug: 'studio-persona', content: '稳重简洁的助手' },
        skills: [{ slug: 'pack-demo-skill', content: VALID_SKILL_MD }],
        deposits: [{ slug: 'pack-demo-rule', depositMd: VALID_DEPOSIT_MD }],
      },
    })
    expect(expRes.status).toBe(200)
    const pack = expRes.json.pack as Record<string, unknown>
    const summary = expRes.json.summary as { workflows: string[]; skills: string[]; deposits: string[]; publicMemoriesCount: number }
    expect(summary.workflows).toEqual(['team-sync'])
    expect(summary.skills).toEqual(['pack-demo-skill'])
    expect(summary.deposits).toEqual(['pack-demo-rule'])
    expect(summary.publicMemoriesCount).toBe(1)
    expect(listM0ByType(src.app, 'agent_pack.exported')).toHaveLength(1)

    const tamperedRes = await sendHttp({
      port: dst.port, method: 'POST', path: '/api/agent-pack/import',
      body: { pack: { ...pack, name: 'tampered' }, dryRun: true },
    })
    expect(tamperedRes.status).toBe(400)

    const codeRes = await sendHttp({
      port: dst.port, method: 'POST', path: '/api/agent-pack/import',
      body: { pack: { ...pack, deposits: [{ slug: 'pack-demo-rule', depositMd: VALID_DEPOSIT_MD, filename: 'evil.ts' }] }, dryRun: true },
    })
    expect(codeRes.status).toBe(400)

    const previewRes = await sendHttp({
      port: dst.port, method: 'POST', path: '/api/agent-pack/import',
      body: { pack, dryRun: true },
    })
    expect(previewRes.status).toBe(200)
    expect(previewRes.json.ok).toBe(true)
    expect(previewRes.json.preview).toBe(true)
    expect((previewRes.json.summary as { publicMemoriesCount: number }).publicMemoriesCount).toBe(1)

    expect(dst.app.workflows.getRecipe('team-sync')).toBeUndefined()
    expect(existsSync(join(dst.stateDir, 'skills', 'pack-demo-skill'))).toBe(false)
    expect(existsSync(join(dst.stateDir, 'modules', 'pack-demo-rule'))).toBe(false)
    expect(existsSync(join(dst.stateDir, 'interconnect', 'persona-drafts', 'studio-persona.md'))).toBe(false)
    expect(listM0ByType(dst.app, 'agent_pack.imported')).toHaveLength(0)

    const noRevealConfirm = await sendHttp({
      port: dst.port, method: 'POST', path: '/api/agent-pack/import',
      body: { pack, dryRun: false, confirm: true },
    })
    expect(noRevealConfirm.status).toBe(403)
    expect(dst.app.workflows.getRecipe('team-sync')).toBeUndefined()

    const applyRes = await sendHttp({
      port: dst.port, method: 'POST', path: '/api/agent-pack/import',
      headers: { 'x-dsh-human-reveal': '1' },
      body: { pack, dryRun: false, confirm: true },
    })
    expect(applyRes.status).toBe(200)
    expect(applyRes.json.ok).toBe(true)
    expect(applyRes.json.preview).toBe(false)
    expect(listM0ByType(dst.app, 'agent_pack.imported')).toHaveLength(1)

    const wf = dst.app.workflows.getRecipe('team-sync')
    expect(wf?.enabled).toBe(false)
    expect(wf?.draftedBy).toBe('agent')
    expect(dst.app.skills.listForWorkspace().find(s => s.name === 'pack-demo-skill')?.enabled).toBe(false)
    expect(dst.app.modules.get('pack-demo-rule')?.stage).toBe('disabled')
    const report = applyRes.json.report as { personaDraftPath?: string }
    expect(readFileSync(report.personaDraftPath!, 'utf8')).toContain('稳重简洁')
    const memPages = await listMemoryPages(dst.app.host.memoryDir, ['m1'])
    const importedMem = memPages.flatMap(p => p.page.layer === 'm1' ? p.page.entries : [])[0]
    expect(importedMem?.clearance).toBe('workspace')
    expect(importedMem?.taint).toBe('external_untrusted')

    const tools = buildInterconnectSecretaryTools({
      store: dst.app.envoyStore, vault: dst.app.connectors.vault, getSelfNodeId: () => 'n1',
    })
    expect(tools.find(t => t.name === 'envoy_grant_manage')?.description).toContain('设置 → 高级 → 运维与通知 → 外部智能体互联与能力包')
  })
})
