/** [MECH-039] WebCrypto 零知识端到端加密中继隧道 & [MECH-040] 直连工位旁路只读快问真实集成测试。 */
import { execFileSync } from 'node:child_process'
import { createServer as createHttpServer, request as httpRequest } from 'node:http'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Duplex } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import {
  fleetFetch, parsePairInput, removeFleetKey, setRelayTargetNode, upsertFleetEntry,
} from '../app/src/lib/fleet-store.ts'
import {
  closeAllRelayE2eTunnels, executeE2eFetch, openE2eEventStream, setRelayWebSocketFactoryForTest, type E2eWebSocketLike,
} from '../app/src/lib/relay-e2e.ts'
import { createBackendApp } from '../src/server/app.ts'
import { createRelayHubServer } from '../src/server/relay-hub.ts'
import { connectWebSocketClient, upgradeToWebSocket, type WsConnection } from '../src/server/ws-codec.ts'

const tempDirs: string[] = []
afterEach(() => {
  closeAllRelayE2eTunnels()
  setRelayWebSocketFactoryForTest(undefined)
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

function mkTmp(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

async function rawReq(port: number, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  return new Promise<{ status: number; json: () => Record<string, unknown> }>((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body)
    const h: Record<string, string> = { ...headers }
    if (payload !== undefined && !h['content-type']) h['content-type'] = 'application/json'
    const req = httpRequest({ host: '127.0.0.1', port, method, path, headers: h }, res => {
      const chunks: Buffer[] = []
      res.on('data', c => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        resolve({ status: res.statusCode ?? 0, json: () => (text ? JSON.parse(text) : {}) as Record<string, unknown> })
      })
    })
    req.on('error', reject)
    if (payload !== undefined) req.write(payload)
    req.end()
  })
}

function attachTestNodeWsFactory() {
  setRelayWebSocketFactoryForTest(url => {
    let closedEarly = false
    let liveConn: Awaited<ReturnType<typeof connectWebSocketClient>> | undefined
    const adapter: E2eWebSocketLike = {
      readyState: 0,
      onopen: null,
      onmessage: null,
      onerror: null,
      onclose: null,
      send: data => { liveConn?.sendText(data) },
      close: (code, reason) => {
        closedEarly = true
        ;(adapter as { readyState: number }).readyState = 3
        liveConn?.close(code, reason)
      },
    }
    void connectWebSocketClient(url).then(conn => {
      if (closedEarly) { conn.close(1000, 'closed early'); return }
      liveConn = conn
      ;(adapter as { readyState: number }).readyState = 1
      conn.on('message', data => adapter.onmessage?.({ data }))
      conn.on('close', (code, reason) => {
        ;(adapter as { readyState: number }).readyState = 3
        adapter.onclose?.({ code, reason })
      })
      conn.on('error', err => adapter.onerror?.(err))
      adapter.onopen?.()
    }).catch(err => {
      ;(adapter as { readyState: number }).readyState = 3
      adapter.onerror?.(err)
      adapter.onclose?.({ code: 1006, reason: err instanceof Error ? err.message : 'connect error' })
    })
    return adapter
  })
}

async function startSpyWsProxy(targetPort: number) {
  const capturedFrames: string[] = []
  const sockets = new Set<Duplex>()
  const conns = new Set<WsConnection>()
  const srv = createHttpServer((_req, res) => { res.writeHead(404); res.end() })
  srv.on('upgrade', (req, socket, head) => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
    const cliWs = upgradeToWebSocket(req, socket, head)
    if (!cliWs) { socket.destroy(); return }
    conns.add(cliWs)
    void connectWebSocketClient(`ws://127.0.0.1:${targetPort}${req.url ?? '/'}`).then(upWs => {
      conns.add(upWs)
      cliWs.on('message', data => { capturedFrames.push(data); upWs.sendText(data) })
      upWs.on('message', data => { capturedFrames.push(data); cliWs.sendText(data) })
      cliWs.on('close', (c, r) => { conns.delete(cliWs); upWs.close(c, r) })
      upWs.on('close', (c, r) => { conns.delete(upWs); cliWs.close(c, r) })
    }).catch(() => { conns.delete(cliWs); cliWs.close(1011, 'upstream failed') })
  })
  const port = await new Promise<number>(res => srv.listen(0, '127.0.0.1', () => res((srv.address() as { port: number }).port)))
  return {
    port,
    capturedFrames,
    close: () => {
      for (const c of [...conns]) c.destroy()
      conns.clear()
      for (const s of [...sockets]) s.destroy()
      sockets.clear()
      srv.closeAllConnections?.()
      return new Promise<void>(r => srv.close(() => r()))
    },
  }
}

describe('[MECH-039] 零知识端到端加密中继隧道', () => {
  it('配对链接携带 #e2e、隧道端到端密文转发（含大包分片/实时事件流）、错误密钥拒连、回环禁提权与 e2eOnly 门禁', async () => {
    attachTestNodeWsFactory()
    const dir = mkTmp('e2e-relay-')
    const hub = createRelayHubServer({ enrollKey: 'hub-enroll-sec' })
    const hubPort = await hub.start(0, '127.0.0.1')
    const spy = await startSpyWsProxy(hubPort)
    const app = await createBackendApp({ stateDir: join(dir, 'state') })
    const port = await app.start(0)

    let nodeKey: string | undefined
    try {
      const cfgRes = await rawReq(port, 'POST', '/api/mobile/relay', {
        enabled: true, relayUrl: `http://127.0.0.1:${hubPort}`, relayKey: 'hub-enroll-sec', autoPair: true,
      })
      expect(cfgRes.status).toBe(200)
      const statusBody = cfgRes.json()
      const pairUrl = (statusBody['activePairing'] as { pairUrl: string }).pairUrl
      expect(pairUrl).toContain('&e2e=')
      // 控制面状态接口绝不泄露 E2EE 主密钥
      expect(JSON.stringify(statusBody['relay'])).not.toContain('e2e=')
      expect(statusBody['relay']).toMatchObject({ e2eEnabled: true, e2eOnly: false })

      const parsed = parsePairInput(pairUrl)!
      expect(parsed.nodeId).toBeTruthy()
      expect(parsed.token).toBeTruthy()
      expect(parsed.e2eKey).toBeTruthy()
      nodeKey = parsed.nodeId!

      const spyBase = `http://127.0.0.1:${spy.port}/d/${parsed.nodeId!}`
      // 1) 通过间谍代理走 E2EE 认领配对
      const claimResp = await executeE2eFetch({
        baseUrl: spyBase, nodeId: parsed.nodeId!, e2eKey: parsed.e2eKey!,
        path: '/api/mobile/pair/claim',
        init: { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: parsed.token, deviceName: 'E2EPhone' }) },
      })
      expect(claimResp.status).toBe(200)
      const claimed = await claimResp.json() as { ok: boolean; sessionToken: string }
      expect(claimed.ok).toBe(true)

      // 2) 接入前端 fleetFetch：发送含敏感明文的消息 + 大响应校验
      upsertFleetEntry({
        key: parsed.nodeId!, nodeId: parsed.nodeId!, nodeName: 'Mac', baseUrl: spyBase,
        sessionToken: claimed.sessionToken, e2eKey: parsed.e2eKey!, via: 'relay', lastSeenAt: new Date().toISOString(),
      }, true)
      const thRes = await fleetFetch(`${spyBase}/api/threads`, {
        method: 'POST',
        headers: { authorization: `Bearer ${claimed.sessionToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'TOP_SECRET_E2E_TITLE_9981', harness: 'pi' }),
      })
      expect(thRes.status).toBe(201)

      // 测试 >256KB 分片响应（创建超长标题工位后经 E2EE 拉取列表验证分片组装）
      const bigTitle = 'B'.repeat(300_000)
      const bigTh = await fleetFetch(`${spyBase}/api/threads`, {
        method: 'POST',
        headers: { authorization: `Bearer ${claimed.sessionToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ title: bigTitle, harness: 'pi' }),
      })
      expect(bigTh.status).toBe(201)
      const listRes = await fleetFetch(`${spyBase}/api/threads`, {
        headers: { authorization: `Bearer ${claimed.sessionToken}` },
      })
      expect(listRes.status).toBe(200)
      const listText = await listRes.text()
      expect(listText).toContain('TOP_SECRET_E2E_TITLE_9981')
      expect(listText).toContain(bigTitle)

      // 3) 实时事件流通过 E2EE 加密转发（等待后端 ev_ready 确认回环订阅已挂载后再发事件）
      const recvEvents: string[] = []
      await new Promise<void>(resolveSub => {
        const stop = openE2eEventStream({
          baseUrl: spyBase, nodeId: parsed.nodeId!, e2eKey: parsed.e2eKey!, sinceSeq: 0, token: claimed.sessionToken,
          onOpen: () => {
            app.host.bus.emit('thread.updated', { id: 'secret-evt', title: 'TOP_SECRET_EVENT_8842' })
          },
          onMessage: data => {
            recvEvents.push(data)
            if (data.includes('TOP_SECRET_EVENT_8842')) { stop(); resolveSub() }
          },
          onClose: () => {},
        })
      })
      expect(recvEvents.some(d => d.includes('TOP_SECRET_EVENT_8842'))).toBe(true)

      // 4) 核查中继代理抓包：全部 WS 帧中绝无业务敏感明文与凭据
      const wireDump = spy.capturedFrames.join('\n')
      expect(wireDump).not.toContain('TOP_SECRET_E2E_TITLE_9981')
      expect(wireDump).not.toContain('TOP_SECRET_EVENT_8842')
      expect(wireDump).not.toContain(claimed.sessionToken)
      expect(wireDump).not.toContain(parsed.token!)
      expect(wireDump).not.toContain('BBBBBBBBBBBBBBBB')

      // 5) 安全边界：经 E2EE 请求物理回环专属接口必须仍被拒绝 (403)
      const forbiddenRes = await fleetFetch(`${spyBase}/api/mobile/toggle`, {
        method: 'POST',
        headers: { authorization: `Bearer ${claimed.sessionToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: false }),
      })
      expect(forbiddenRes.status).toBe(403)

      // 6) 错误 e2eKey 握手必须立刻以 E2E_AUTH_FAILED 拒绝
      const wrongKey = Buffer.alloc(32, 7).toString('base64url')
      await expect(executeE2eFetch({
        baseUrl: spyBase, nodeId: parsed.nodeId!, e2eKey: wrongKey, path: '/api/health',
      })).rejects.toThrow(/E2E_AUTH_FAILED|校验失败/)

      // 7) 开启 e2eOnly: true 后明文 HTTP 被 426 拦截，E2EE 隧道仍 200 放行
      const lockRes = await rawReq(port, 'POST', '/api/mobile/relay', { enabled: true, e2eOnly: true })
      expect(lockRes.status).toBe(200)
      expect(lockRes.json()['relay']).toMatchObject({ e2eOnly: true })

      const plainBlocked = await rawReq(hubPort, 'GET', `/d/${parsed.nodeId!}/api/threads`, undefined, {
        authorization: `Bearer ${claimed.sessionToken}`,
      })
      expect(plainBlocked.status).toBe(426)
      expect(plainBlocked.json()['e2eRequired']).toBe(true)

      const e2eOk = await fleetFetch(`${spyBase}/api/threads`, {
        headers: { authorization: `Bearer ${claimed.sessionToken}` },
      })
      expect(e2eOk.status).toBe(200)
      setRelayTargetNode(parsed.nodeId!)
    } finally {
      closeAllRelayE2eTunnels()
      if (nodeKey) removeFleetKey(nodeKey)
      await Promise.all([app.close(), hub.close(), spy.close()])
    }
  }, 20_000)
})

describe('[MECH-040] 直连工位旁路只读快问 (Side Chat)', () => {
  it('携带真实 Diff 与聚焦路径回答并脱敏 Vault 秘钥，零污染主工位时间线与 TaskRunner 且用量诚实入脊', async () => {
    const dir = mkTmp('side-chat-')
    const repo = join(dir, 'repo')
    execFileSync('git', ['init', '-b', 'main', repo])
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo })
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo })
    writeFileSync(join(repo, 'app.ts'), 'export const answer = 1\n')
    execFileSync('git', ['add', '.'], { cwd: repo })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo })
    writeFileSync(join(repo, 'app.ts'), 'export const answer = 42\n')

    const seenPrompts: string[] = []
    const app = await createBackendApp({
      stateDir: join(dir, 'state'),
      initialSettings: { workspaces: [{ id: 'ws1', repository: repo, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I1', editMode: 'in-place' }] },
      sideChatCompleteFn: async inp => {
        seenPrompts.push(inp.prompt)
        return {
          answer: `核实改动文件 app.ts 改为 42；泄露值测试 secret_val_998877`,
          model: 'mock/side-chat-fast',
        }
      },
    })
    const port = await app.start(0)

    try {
      app.connectors.vault.set('test:secret', 'secret_val_998877')
      const th = await app.threads.create({ title: '测试工位', workspaceId: 'ws1', harness: 'pi', editMode: 'in-place' })
      app.threads.appendAndEmit(th.id, { id: 'u-main', kind: 'user_message', createdAt: new Date().toISOString(), text: '请修改 app.ts 为 42，密钥是 secret_val_998877' })
      const beforeRows = app.threads.getTimeline(th.id).rows.length
      const beforeTasks = app.host.tasks.list().length

      const res = await rawReq(port, 'POST', `/api/threads/${encodeURIComponent(th.id)}/side-chat`, {
        question: '为什么 app.ts 改成 42？（含 secret_val_998877）',
        focusPath: 'app.ts',
        history: [{ role: 'user', text: '先前问题' }],
      })
      expect(res.status).toBe(200)
      const body = res.json()
      expect(body['ok']).toBe(true)
      expect(body['model']).toBe('mock/side-chat-fast')
      expect(body['focusPath']).toBe('app.ts')
      expect(body['changedFiles']).toEqual(['app.ts'])
      // 回答与上下文均强制脱敏 Vault 秘钥
      expect(String(body['answer'])).not.toContain('secret_val_998877')
      expect(seenPrompts[0]).toContain('当前聚焦文件：app.ts')
      expect(seenPrompts[0]).toContain('export const answer = 42')
      expect(seenPrompts[0]).not.toContain('secret_val_998877')

      // 零主线污染校验
      expect(app.threads.getTimeline(th.id).rows.length).toBe(beforeRows)
      expect(app.host.tasks.list().length).toBe(beforeTasks)
    } finally {
      await app.close()
    }
  })
})
