import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SettingsSchema } from '../src/policy.ts'
import { DEFAULT_BUDGET_CONFIG, UNMEASURED_NOTICE } from '../src/runtime/budget-gate.ts'
import { encodeBplist } from '../src/runtime/im-monitor/bplist.ts'
import { parseUsernotedRow } from '../src/runtime/im-monitor/parsers.ts'
import { ImMonitorService } from '../src/runtime/im-monitor/service.ts'
import { createSandboxedBashOperations, isOsSandboxAvailable } from '../src/runtime/sandbox.ts'
import { createBackendApp, type BackendAppOptions } from '../src/server/app.ts'
import { createRelayHubServer } from '../src/server/relay-hub.ts'
import { buildSensitiveStateDenyReadDirs } from '../src/workspaces/general-space.ts'

const PNG_1X1_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
const cleanups: Array<() => Promise<void> | void> = []

function mkTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanups.push(() => { try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ } })
  return dir
}

async function startHttp(handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>) {
  const srv = createServer((req, res) => {
    void Promise.resolve(handler(req, res)).catch(err => {
      if (!res.headersSent) { res.writeHead(500); res.end(err instanceof Error ? err.message : String(err)) }
    })
  })
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', () => r()))
  const port = (srv.address() as AddressInfo).port
  cleanups.push(() => new Promise<void>(r => { srv.closeAllConnections?.(); srv.close(() => r()) }))
  return { origin: `http://127.0.0.1:${port}`, port }
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c))
  return Buffer.concat(chunks).toString('utf8')
}

function listFilesRecursive(dir: string): string[] {
  if (!existsSync(dir)) return []
  const out: string[] = []
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, ent.name)
    if (ent.isDirectory()) out.push(...listFilesRecursive(abs))
    else if (ent.isFile()) out.push(abs)
  }
  return out
}

async function createIsolatedBackend(stateDir: string, extra?: Partial<BackendAppOptions>) {
  const app = await createBackendApp({ stateDir, includeBuiltinDeposits: false, mediaPollIntervalMs: 25, ...extra })
  const port = await app.start(0)
  cleanups.push(() => app.close())
  const baseUrl = `http://127.0.0.1:${port}`
  const fetchLocal = (path: string, init?: RequestInit) => fetch(`${baseUrl}${path}`, init)
  return { app, port, baseUrl, fetchLocal }
}

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
  vi.restoreAllMocks()
})

describe('v9 Phase 4: Media generation subsystem & governance', () => {
  it('1. 覆盖 5 套媒体协议适配器（images / videos含404回退与取消 / audio / gemini header / fal queue），独立 media-blobs 存盘且零写 memory/', async () => {
    const dir = mkTmp('p4-media-')
    const stateDir = join(dir, 'state'), wsDir = join(dir, 'repo')
    mkdirSync(wsDir, { recursive: true })
    let videoPolls = 0, geminiAuthHeader = '', falPolls = 0

    const mockMediaSrv = await startHttp(async (req, res) => {
      const url = req.url ?? '/'
      const raw = await readBody(req)
      if (url === '/v1/images/generations') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ data: [{ b64_json: PNG_1X1_B64 }] }))
        return
      }
      if (url === '/v1/videos' && req.method === 'POST') {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'Not found' }))
        return
      }
      if (url === '/v1/video/generations' && req.method === 'POST') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ id: 'vid_job_1', status: 'queued' }))
        return
      }
      if (url === '/v1/video/generations/vid_job_1' && req.method === 'GET') {
        videoPolls++
        res.writeHead(200, { 'content-type': 'application/json' })
        if (videoPolls < 2) { res.end(JSON.stringify({ id: 'vid_job_1', status: 'in_progress' })); return }
        res.end(JSON.stringify({ id: 'vid_job_1', status: 'completed', video_url: `${mockMediaSrv.origin}/assets/sample.mp4` }))
        return
      }
      if (url === '/assets/sample.mp4') {
        res.writeHead(200, { 'content-type': 'video/mp4' })
        res.end(Buffer.from('FAKE_MP4_BYTES_1234'))
        return
      }
      if (url === '/v1/audio/speech') {
        res.writeHead(200, { 'content-type': 'audio/mpeg' })
        res.end(Buffer.from('FAKE_MP3_STREAM'))
        return
      }
      if (url.startsWith('/v1beta/models/') && url.endsWith(':generateContent')) {
        geminiAuthHeader = String(req.headers['x-goog-api-key'] ?? '')
        expect(url).not.toContain('key=')
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: PNG_1X1_B64 } }] } }] }))
        return
      }
      if (url === '/fal-ai/flux/schnell' && req.method === 'POST') {
        expect(req.headers.authorization).toBe('Key k-fal-secret')
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          request_id: 'fal_req_1',
          status_url: `${mockMediaSrv.origin}/fal/status/1`,
          response_url: `${mockMediaSrv.origin}/fal/result/1`,
        }))
        return
      }
      if (url === '/fal/status/1') {
        falPolls++
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ status: falPolls >= 2 ? 'COMPLETED' : 'IN_QUEUE' }))
        return
      }
      if (url === '/fal/result/1') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ images: [{ url: `${mockMediaSrv.origin}/assets/fal.png` }] }))
        return
      }
      if (url === '/assets/fal.png') {
        res.writeHead(200, { 'content-type': 'image/png' })
        res.end(Buffer.from(PNG_1X1_B64, 'base64'))
        return
      }
      void raw
      res.writeHead(404); res.end('not found')
    })

    const { app, fetchLocal } = await createIsolatedBackend(stateDir, {
      initialSettings: SettingsSchema.parse({ workspaces: [{ id: 'proj', repository: wsDir, baseBranch: 'main' }] }),
    })
    const memoryFilesBefore = listFilesRecursive(join(stateDir, 'memory')).map(p => p.slice(stateDir.length)).sort()

    app.host.providers.upsertProvider({
      id: 'oai-media', name: 'OAI Media', api: 'openai-completions', baseUrl: mockMediaSrv.origin,
      apiKey: 'sk-oai-test', modalities: ['image', 'video', 'audio'],
      models: [
        { id: 'gpt-image-2.6-sunburst', name: 'Image' },
        { id: 'veo-3.1-fast', name: 'Veo' },
        { id: 'tts-1', name: 'TTS' },
      ],
    })
    app.host.providers.upsertProvider({
      id: 'gem-media', name: 'Gemini Media', api: 'google-generative-ai', baseUrl: mockMediaSrv.origin,
      apiKey: 'sk-gem-header-only', modalities: ['image'], models: [{ id: 'gemini-3.1-flash-image', name: 'Nano Banana' }],
    })
    app.host.providers.upsertProvider({
      id: 'fal-media', name: 'Fal Queue', api: 'openai-completions', baseUrl: mockMediaSrv.origin,
      apiKey: 'k-fal-secret', modalities: ['image'], models: [{ id: 'fal-ai/flux/schnell', name: 'Flux' }],
    })

    const imgRes = await app.mediaRunner.submit({ kind: 'image', providerId: 'oai-media', origin: 'boss', prompt: 'sunlit paper studio', wait: true })
    expect(imgRes.ok).toBe(true)
    expect(imgRes.artifacts).toHaveLength(1)
    const imgId = imgRes.artifacts![0]!.id

    const vidRes = await app.mediaRunner.submit({ kind: 'video', providerId: 'oai-media', origin: 'boss', prompt: 'camera pan sk-oai-test', wait: true })
    expect(vidRes.ok).toBe(true)
    expect(vidRes.artifacts?.[0]?.mimeType).toBe('video/mp4')
    expect(vidRes.artifacts?.[0]?.prompt).not.toContain('sk-oai-test')
    expect(videoPolls).toBeGreaterThanOrEqual(2)

    const audRes = await app.mediaRunner.submit({ kind: 'audio', providerId: 'oai-media', origin: 'boss', prompt: 'hello world', wait: true })
    expect(audRes.ok).toBe(true)
    expect(audRes.artifacts?.[0]?.mimeType).toContain('audio')

    const gemRes = await app.mediaRunner.submit({ kind: 'image', providerId: 'gem-media', origin: 'boss', model: 'gemini-3.1-flash-image', prompt: 'nano sketch', wait: true })
    expect(gemRes.ok).toBe(true)
    expect(geminiAuthHeader).toBe('sk-gem-header-only')

    const falRes = await app.mediaRunner.submit({ kind: 'image', providerId: 'fal-media', origin: 'boss', protocol: 'fal-queue', model: 'fal-ai/flux/schnell', prompt: 'flux owl', wait: true })
    expect(falRes.ok).toBe(true)
    expect(falPolls).toBeGreaterThanOrEqual(2)

    // 验证 HTTP 内容代理强制安全响应头，且 memory/ 目录零文件增加
    const contentRes = await fetchLocal(`/api/media/artifacts/${encodeURIComponent(imgId)}/content`)
    expect(contentRes.status).toBe(200)
    expect(contentRes.headers.get('content-security-policy')).toBe("default-src 'none'")
    expect(contentRes.headers.get('x-content-type-options')).toBe('nosniff')
    const memoryFilesAfter = listFilesRecursive(join(stateDir, 'memory')).map(p => p.slice(stateDir.length)).sort()
    expect(memoryFilesAfter).toEqual(memoryFilesBefore)
    expect(app.mediaStore.resolveMediaPath(imgId)).toContain(join('media-blobs', 'blobs'))

    // 验证异步视频任务 cancel
    videoPolls = -999
    const asyncSub = await app.mediaRunner.submit({ kind: 'video', providerId: 'oai-media', origin: 'boss', prompt: 'cancellable job', wait: false })
    expect(asyncSub.status).toBe('polling')
    const cancelRes = await fetchLocal(`/api/media/jobs/${encodeURIComponent(asyncSub.job!.id)}/cancel`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    })
    expect(cancelRes.status).toBe(200)
    expect(app.mediaStore.getJob(asyncSub.job!.id)?.status).toBe('cancelled')

    // @media:<id> 血缘引用跟踪 + 置顶保护 + 过期及孤儿 blob GC + M0 media.gc
    const { resolveMediaRefsInTurn } = await import('../src/runtime/media/index.ts')
    const turnRefs = resolveMediaRefsInTurn({ mediaStore: app.mediaStore, text: `参考图片 @media:${imgId} 与 media:${gemRes.artifacts![0]!.id}`, refKey: 'thread:th-active' })
    expect(turnRefs.resolvedRefs.map(r => r.artifact.id)).toEqual(expect.arrayContaining([imgId, gemRes.artifacts![0]!.id]))
    expect(turnRefs.imageBlocks.length).toBeGreaterThanOrEqual(1)
    expect(turnRefs.promptHint).toContain(imgId)

    app.mediaStore.setPinned(falRes.artifacts![0]!.id, true)
    const staleOrphan = join(app.mediaStore.blobsDir, 'orphan-blob.bin')
    writeFileSync(staleOrphan, Buffer.from('ORPHAN'))
    const twoMinsAgo = new Date(Date.now() - 120_000)
    utimesSync(staleOrphan, twoMinsAgo, twoMinsAgo)
    writeFileSync(join(app.mediaStore.blobsDir, 'orphan-fresh.bin'), Buffer.from('FRESH'))
    // 通过将非置顶且未在 activeThreadIds 里的音频产物时间篡改回 60 天前测试保留策略与回收
    const audioId = audRes.artifacts![0]!.id
    const savedArts = app.host.store.getRaw<Array<Record<string, unknown>>>('v9-media-artifacts') ?? []
    const sixtyDaysAgo = new Date(Date.now() - 60 * 86_400_000).toISOString()
    app.host.store.setRaw('v9-media-artifacts', savedArts.map(a => a.id === audioId ? { ...a, createdAt: sixtyDaysAgo, lastReferencedAt: sixtyDaysAgo } : a))

    const gcRes = await fetchLocal('/api/media/gc', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ dryRun: false, retentionDays: 30 }),
    }).then(r => r.json()) as { removedArtifactIds: string[]; keptArtifactIds: string[]; removedOrphanFiles: string[]; reclaimedBytes: number }
    expect(gcRes.removedArtifactIds).toContain(audioId)
    expect(gcRes.removedOrphanFiles).toContain('orphan-blob.bin')
    expect(gcRes.removedOrphanFiles).not.toContain('orphan-fresh.bin')
    expect(gcRes.keptArtifactIds).toContain(falRes.artifacts![0]!.id)
    expect(gcRes.reclaimedBytes).toBeGreaterThan(0)

    const m0Events = (app.host.store.db.prepare('SELECT value FROM event_spine').all() as Array<{ value: string }>)
      .map(r => JSON.parse(r.value) as { type: string })
    expect(m0Events.some(e => e.type === 'media.gc')).toBe(true)

    // Worker /mcp generate_media 调用实测（首次标准策略触发裁决，批准 persistent 后放行并产出 @media:）
    const unsubApprove = app.host.bus.subscribe(ev => {
      if (ev.type !== 'ruling.queued') return
      const r = ev.data as { id?: string; toolName?: string } | undefined
      if (r?.id && r.toolName === 'generate_media') {
        app.host.rulings.resolve(r.id, { decision: 'approve', grantScope: 'persistent' })
      }
    })
    const gwOrigin = app.host.providers.gateway.getOrigin()!
    const wTok = app.host.providers.gateway.issueToken({ role: 'worker', threadId: 'tk-media-1', workDir: wsDir, workspaceId: 'proj' })
    const mcpRes = await fetch(`${gwOrigin}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${wTok}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'generate_media', arguments: { kind: 'image', providerId: 'oai-media', prompt: 'via mcp bridge' } } }),
    }).then(r => r.json()) as { result?: { content?: Array<{ text: string }> } }
    unsubApprove()
    expect(mcpRes.result?.content?.[0]?.text).toContain('@media:')
  }, 20_000)

  it('2. AssetPolicy readonly 拒写 & headless 挂起裁决、BudgetGate 402 硬停加额恢复，以及 Seatbelt 对 media-blobs 只读禁写', async () => {
    const dir = mkTmp('p4-gov-')
    const stateDir = join(dir, 'state'), wsDir = join(dir, 'repo')
    mkdirSync(wsDir, { recursive: true })
    const mediaSrv = await startHttp((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ b64_json: PNG_1X1_B64 }] }))
    })
    const { app, fetchLocal } = await createIsolatedBackend(stateDir, {
      initialSettings: SettingsSchema.parse({ workspaces: [{ id: 'proj', repository: wsDir, baseBranch: 'main' }] }),
    })
    app.host.providers.upsertProvider({
      id: 'oai-gov', name: 'OAI Gov', api: 'openai-completions', baseUrl: mediaSrv.origin,
      apiKey: 'sk-gov', modalities: ['image'], models: [{ id: 'gpt-image-2.6-sunburst', name: 'Image' }],
    })

    // headless -> 无持久授权时立即挂起为 blocked_prereq 缺件/确认票（禁止阻塞在交互弹窗上）
    const headlessRes = await app.mediaRunner.submit({ kind: 'image', providerId: 'oai-gov', prompt: 'headless test', headless: true, wait: true })
    expect(headlessRes.ok).toBe(false)
    expect(headlessRes.status).toBe('blocked_prereq')
    expect(headlessRes.rulingId).toBeTruthy()

    // readonly -> 硬拒写
    app.assetPolicies.setAssetOverride('model', 'oai-gov', 'readonly')
    const roRes = await app.mediaRunner.submit({ kind: 'image', providerId: 'oai-gov', prompt: 'ro deny', wait: true })
    expect(roRes.ok).toBe(false)
    expect(roRes.error).toContain('只读')
    app.assetPolicies.setAssetOverride('model', 'oai-gov', 'standard')

    // 无单价时走 BudgetGate 次数保护 + 达 1 次上限后触发 HTTP 402 硬停与加额恢复
    await fetchLocal('/api/assets/budgets', {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...DEFAULT_BUDGET_CONFIG, mediaTaskMaxCalls: 1, mediaDailyMaxCalls: 1 }),
    })
    const ok1 = await fetchLocal('/api/media/jobs', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'image', providerId: 'oai-gov', prompt: 'call 1', wait: true }),
    })
    expect(ok1.status).toBe(200)
    const ok1Json = await ok1.json() as { artifacts?: Array<{ costStatus?: string }> }
    expect(ok1Json.artifacts?.[0]?.costStatus).toBe('unmeasured')

    const stop2 = await fetchLocal('/api/media/jobs', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'image', providerId: 'oai-gov', prompt: 'call 2', wait: true }),
    })
    expect(stop2.status).toBe(402)
    const stopJson = await stop2.json() as { status: string; error?: string }
    expect(stopJson.status).toBe('blocked_prereq')
    expect(stopJson.error).toContain(UNMEASURED_NOTICE)

    // override 加额后立即放行第 2 次
    await fetchLocal('/api/assets/budgets/override', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ assetId: 'model:oai-gov', extraCalls: 5 }),
    })
    const ok3 = await fetchLocal('/api/media/jobs', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'image', providerId: 'oai-gov', prompt: 'call 3', wait: true }),
    })
    expect(ok3.status).toBe(200)

    // Seatbelt 对 media-blobs 开放只读，禁止写 media-blobs，且继续封锁 connectors
    const denyDirs = buildSensitiveStateDenyReadDirs(stateDir)
    expect(denyDirs.some(d => d.includes('media-blobs'))).toBe(false)
    expect(denyDirs.some(d => d.includes('connectors'))).toBe(true)
    if (isOsSandboxAvailable()) {
      const sampleArt = app.mediaStore.listArtifacts()[0]!
      const blobPath = app.mediaStore.resolveMediaPath(sampleArt.id)!
      mkdirSync(join(stateDir, 'connectors'), { recursive: true })
      writeFileSync(join(stateDir, 'connectors', 'secret.json'), 'SECRET_CONN', 'utf8')
      const sb = createSandboxedBashOperations(wsDir, { extraDenyReadDirs: denyDirs })
      let readOut = ''
      const r1 = await sb.operations.exec(`test -r "${blobPath}" && echo READ_OK`, wsDir, { onData: d => { readOut += d.toString() } })
      expect(r1.exitCode).toBe(0)
      expect(readOut).toContain('READ_OK')
      const r2 = await sb.operations.exec(`echo hack > "${app.mediaStore.mediaDir}/evil.txt"`, wsDir, { onData: () => {} })
      expect(r2.exitCode).not.toBe(0)
      expect(existsSync(join(app.mediaStore.mediaDir, 'evil.txt'))).toBe(false)
      const r3 = await sb.operations.exec(`cat "${join(stateDir, 'connectors', 'secret.json')}"`, wsDir, { onData: () => {} })
      expect(r3.exitCode).not.toBe(0)
    }
  }, 20_000)

  it('3. Muse VPS 持久化边缘信箱重启耐受、离线直复 200（无 502）、3 工具严格白名单与防投毒 external_untrusted + im-monitor 默认隔离', async () => {
    const dir = mkTmp('p4-muse-')
    const relayDataDir = join(dir, 'relay-data'), stateDir = join(dir, 'state'), wsDir = join(dir, 'repo')
    mkdirSync(relayDataDir, { recursive: true }); mkdirSync(wsDir, { recursive: true })

    // 先不启动本机 Mac，只启动带持久化目录的 Relay Hub，模拟 Mac 休眠/合盖期间 Muse 请求 VPS
    let hub = createRelayHubServer({ enrollKey: 'relay-enroll-secret', dataDir: relayDataDir })
    let hubPort = await hub.start(0, '127.0.0.1')

    const { app, fetchLocal } = await createIsolatedBackend(stateDir, {
      initialSettings: SettingsSchema.parse({ workspaces: [{ id: 'proj', repository: wsDir, baseBranch: 'main' }] }),
    })
    const selfNodeId = app.mobileAuth.getNodeIdentity().nodeId

    // 签发 Muse 节点令牌 -> 配对同步进 Hub
    const issued = app.museBridge.issuePeer('Muse Alpha')
    const badRes = await fetch(`http://127.0.0.1:${hubPort}/mcp/muse`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer wrong_token' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    })
    expect(badRes.status).toBe(401)

    // 先直接测试本地 /mcp/muse + L4 诚实边界与 HTTP 状态接口
    const localMcpList = await fetchLocal('/mcp/muse', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${issued.plaintextToken}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    }).then(r => r.json()) as { result: { tools: Array<{ name: string }> } }
    expect(localMcpList.result.tools.map(t => t.name)).toEqual(['report_to_inbox', 'pull_assigned_tasks', 'ack_task'])

    // 非白名单工具直接被拒（防止任意 exec/memory_write 等扩权）
    const forbiddenTool = await fetchLocal('/mcp/muse', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${issued.plaintextToken}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'exec_shell', arguments: { cmd: 'id' } } }),
    }).then(r => r.json()) as { result?: { isError?: boolean; content?: Array<{ text: string }> } }
    expect(forbiddenTool.result?.isError).toBe(true)
    expect(forbiddenTool.result?.content?.[0]?.text).toContain('Forbidden tool')

    // Parity 矩阵 L4 诚实标注 + 未有活动时 fixture_verified，收到交互后变 verified
    const parityBefore = await fetchLocal('/api/harnesses/parity').then(r => r.json()) as { items: Array<{ id: string; measuredStatus: string; notes: string }> }
    const museBefore = parityBefore.items.find(x => x.id === 'muse')
    expect(museBefore?.measuredStatus).toBe('fixture_verified')
    expect(museBefore?.notes).toContain('unmeasured')

    // 通过 RelayConfig 将本机连接至 Hub，同步 peer + 分派 1 个 L2 任务后断开 Mac，验证 Hub 重启耐受与离线响应（绝不返回 502）
    await app.mobileWan.relay.configure({ enabled: true, relayUrl: `http://127.0.0.1:${hubPort}`, relayKey: 'relay-enroll-secret' })
    for (let i = 0; i < 40 && app.mobileWan.relay.getStatus().state !== 'connected'; i++) await new Promise(r => setTimeout(r, 25))
    expect(app.mobileWan.relay.getStatus().state).toBe('connected')

    const taskRes = await fetchLocal('/api/muse/tasks', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: '每日竞品摘要', prompt: '梳理昨天 3 条动态' }),
    }).then(r => r.json()) as { task: { id: string } }
    await new Promise(r => setTimeout(r, 60))

    // 断开 Mac 与重启 VPS Relay Hub，验证磁盘持久化恢复
    await app.mobileWan.relay.configure({ enabled: false })
    await hub.close()
    hub = createRelayHubServer({ enrollKey: 'relay-enroll-secret', dataDir: relayDataDir })
    hubPort = await hub.start(0, '127.0.0.1')

    // Mac 离线期，Muse 通过 /d/<nodeId>/mcp/muse 上报 + 拉取 + 回执，禁止返回 502
    const repOff = await fetch(`http://127.0.0.1:${hubPort}/d/${encodeURIComponent(selfNodeId)}/mcp/muse`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${issued.plaintextToken}` },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 10, method: 'tools/call',
        params: { name: 'report_to_inbox', arguments: { title: '离线研究结果', summary: '发现关键线索 ALPHA_MUSE_99', externalId: 'ext-1' } },
      }),
    })
    expect(repOff.status).toBe(200)

    const pullOff = await fetch(`http://127.0.0.1:${hubPort}/mcp/muse`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${issued.plaintextToken}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'pull_assigned_tasks', arguments: { limit: 5 } } }),
    }).then(r => r.json()) as { result: { content: Array<{ text: string }> } }
    const pulledTasks = (JSON.parse(pullOff.result.content[0]!.text) as { tasks: Array<{ taskId: string }> }).tasks
    expect(pulledTasks.some(t => t.taskId === taskRes.task.id)).toBe(true)

    const ackOff = await fetch(`http://127.0.0.1:${hubPort}/mcp/muse`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${issued.plaintextToken}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'ack_task', arguments: { taskId: taskRes.task.id, status: 'completed', summary: '已完成 3 条整理' } } }),
    })
    expect(ackOff.status).toBe(200)

    // Mac 重连后增量同步进本机：写 M0 untrusted + M6 external_untrusted proposal，且未批前严禁污染 M1-M3
    await app.mobileWan.relay.configure({ enabled: true, relayUrl: `http://127.0.0.1:${hubPort}`, relayKey: 'relay-enroll-secret' })
    for (let i = 0; i < 60 && app.museBridge.getStatus().reports.length === 0; i++) await new Promise(r => setTimeout(r, 30))

    const museStatusAfter = app.museBridge.getStatus()
    expect(museStatusAfter.reports.some(r => r.summary.includes('ALPHA_MUSE_99'))).toBe(true)
    expect(museStatusAfter.tasks.find(t => t.id === taskRes.task.id)?.ackStatus).toBe('completed')

    const secCaller = { role: 'secretary' as const, maxClearance: 'private' as const }
    const m3BeforeApprove = await app.host.ftsIndex.search('ALPHA_MUSE_99', secCaller)
    expect(m3BeforeApprove.hits).toHaveLength(0)

    const proposal = app.host.rulings.list({ status: 'pending' }).find(r => r.kind === 'proposal' && r.sourceTrust === 'external_untrusted')
    expect(proposal).toBeTruthy()

    // 老板点选「采纳为记忆」后方写入 M3
    app.host.rulings.resolve(proposal!.id, { decision: 'approve', selectedOptionId: 'adopt_memory', note: '同意入账' })
    let foundHits = 0
    for (let i = 0; i < 40; i++) {
      foundHits = (await app.host.ftsIndex.search('ALPHA_MUSE_99', secCaller)).hits.length
      if (foundHits > 0) break
      await new Promise(r => setTimeout(r, 25))
    }
    expect(foundHits).toBeGreaterThanOrEqual(1)

    await hub.close()

    // im-monitor 默认不包含 muse，仅显式启用时解析 com.meta.muse
    const imDefault = new ImMonitorService({ stateDir: join(dir, 'im-state'), store: app.host.store, vault: app.connectors.vault, inboundSignals: app.inboundSignals })
    expect(imDefault.getPublicConfig().usernoted.platforms).not.toContain('muse')
    const museBlob = encodeBplist({ req: { titl: 'Muse Bot', body: '任务卡住' } })
    expect(parseUsernotedRow(1, 'com.meta.muse', 0, museBlob)?.platform).toBe('muse')
  }, 20_000)
})
