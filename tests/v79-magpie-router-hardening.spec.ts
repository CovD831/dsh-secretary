import { describe, expect, it } from 'vitest'
import {
  CREDIT_COOLDOWN_MS,
  ModelRouter,
  RATE_BACKOFF_BASE_MS,
  classifyUpstreamFailure,
  cooldownFromHeaders,
  inspectRequestContext,
  mapModel,
  modelFamilyOf,
  type RouteCandidate,
} from '../src/runtime/model-router.ts'

function cand(id: string, model = 'claude-sonnet-4-6', weight = 1): RouteCandidate {
  const [providerId = id, keyId = 'default'] = id.split(':')
  return {
    id,
    providerId,
    keyId,
    api: 'anthropic-messages',
    baseUrl: `http://127.0.0.1:9/${providerId}`,
    apiKey: `sk-${id}`,
    model,
    weight,
    label: id,
  }
}

const baseCtx = { sessionKey: 's1|h1', withinTurn: false }

describe('v7.9.10 Card A: Magpie 路由调度与规则加固', () => {
  it('R10 & R9b: mapModel 严禁 memberModel 覆盖显式请求模型且防原型链污染；cross-family 回退不虚报 lockedFamily', () => {
    const mMap = { 'sonnet-*': 'claude-sonnet-4-6', 'exact-alias': 'claude-opus-4-6' }
    expect(mapModel('claude-sonnet-4-6', 'deepseek-v4', mMap)).toBe('claude-sonnet-4-6')
    expect(mapModel('exact-alias', 'deepseek-v4', mMap)).toBe('claude-opus-4-6')
    expect(mapModel('', 'deepseek-v4', mMap)).toBe('deepseek-v4')
    expect(mapModel('toString', undefined, mMap)).toBe('toString')
    expect(mapModel('constructor', undefined, mMap)).toBe('constructor')

    expect(modelFamilyOf('grok-3')).toBe('grok')
    expect(modelFamilyOf('grok-3-mini')).toBe('grok')
    expect(modelFamilyOf('meta-llama/llama-3.3-70b')).toBe('llama')
    expect(modelFamilyOf('mistral-large')).toBe('mistral')

    let now = 1_000_000
    const r = new ModelRouter(() => now)
    const cands = [cand('p1:k1', 'claude-sonnet-4-6'), cand('p2:k1', 'deepseek-v4'), cand('p3:k1', 'gpt-5.4')]
    r.recordAffinity('pool-fam', 's1|h1', 'p1:k1', 'claude-sonnet-4-6', 2048)
    r.recordFail('p1:k1', { action: 'switch', kind: 'auth' }, 401, 'bad key', now)
    const fallbackPlan = r.planRoute({
      targetId: 'pool-fam',
      strategy: 'order',
      affinityMode: 'auto',
      candidates: cands,
      ctx: { sessionKey: 's1|h1', withinTurn: true },
    })
    expect(fallbackPlan.ordered.map(c => c.id)).toEqual(['p2:k1', 'p3:k1'])
    expect(fallbackPlan.lockedFamily).toBeUndefined()
  })

  it('R2 & R11c: Smooth WRR 处理权重分布、冷却节点不跳号且亲和命中不消耗轮转计数', () => {
    let now = 2_000_000
    const r = new ModelRouter(() => now)
    const cands = [cand('p1:default'), cand('p1:k1'), cand('p2:default'), cand('p2:k1')]

    expect(r.planRoute({ targetId: 'rot', strategy: 'rotate', affinityMode: 'auto', candidates: cands, ctx: baseCtx }).ordered[0]!.id).toBe('p1:default')
    expect(r.planRoute({ targetId: 'rot', strategy: 'rotate', affinityMode: 'auto', candidates: cands, ctx: baseCtx }).ordered[0]!.id).toBe('p1:k1')
    r.recordFail('p1:k1', { action: 'switch', kind: 'rate', cooldownMs: 10_000 }, 429, 'rl', now)
    expect(r.planRoute({ targetId: 'rot', strategy: 'rotate', affinityMode: 'auto', candidates: cands, ctx: baseCtx }).ordered[0]!.id).toBe('p2:default')
    expect(r.planRoute({ targetId: 'rot', strategy: 'rotate', affinityMode: 'auto', candidates: cands, ctx: baseCtx }).ordered[0]!.id).toBe('p2:k1')

    // 亲和命中 (kept=true) 不推进 WRR 状态：若推进则会跳过 p2:default 直接选 p2:k1
    const stickCtx = { sessionKey: 'stick|1', withinTurn: false }
    r.recordAffinity('rot', stickCtx.sessionKey, 'p1:default', 'claude-sonnet-4-6', 2048)
    now += 11_000
    for (let i = 0; i < 3; i++) {
      const sticky = r.planRoute({ targetId: 'rot', strategy: 'rotate', affinityMode: 'auto', candidates: cands, ctx: stickCtx })
      expect(sticky.affinity.kept).toBe(true)
      expect(sticky.ordered[0]!.id).toBe('p1:default')
    }
    const afterSticky = r.planRoute({ targetId: 'rot', strategy: 'rotate', affinityMode: 'auto', candidates: cands, ctx: baseCtx })
    expect(afterSticky.ordered[0]!.id).toBe('p2:default')

    // Nginx Smooth WRR 权重 [5, 1, 1]
    const rw = new ModelRouter(() => now)
    const wCands = [cand('A', 'm', 5), cand('B', 'm', 1), cand('C', 'm', 1)]
    const seq: string[] = []
    for (let i = 0; i < 7; i++) {
      seq.push(rw.planRoute({ targetId: 'wrr', strategy: 'rotate', affinityMode: 'off', candidates: wCands, ctx: baseCtx }).ordered[0]!.id)
    }
    expect(seq).toEqual(['A', 'A', 'B', 'A', 'C', 'A', 'A'])
  })

  it('R1: Magpie fast 1/5 未测速探针、10% 抖动容忍、1h 测速过期与亲和命中不消耗探针', () => {
    let now = 3_000_000
    const r = new ModelRouter(() => now)
    const cands = [cand('f0'), cand('f1'), cand('f2')]

    // 冷启动 f0 成功 2500ms；第 1..4 次走 f0，第 5 次探针切 f1，亲和命中不计入第 5 次
    const p1 = r.planRoute({ targetId: 'fast', strategy: 'fast', affinityMode: 'auto', candidates: cands, ctx: baseCtx }).ordered[0]!.id
    expect(p1).toBe('f0')
    r.recordSuccess('f0', 2500, 100, now)

    const stickCtx = { sessionKey: 'fast-stick|1', withinTurn: false }
    r.recordAffinity('fast', stickCtx.sessionKey, 'f0', 'claude-sonnet-4-6', 2048)
    for (let i = 0; i < 5; i++) {
      const sPick = r.planRoute({ targetId: 'fast', strategy: 'fast', affinityMode: 'auto', candidates: cands, ctx: stickCtx })
      expect(sPick.affinity.kept).toBe(true)
      expect(sPick.ordered[0]!.id).toBe('f0')
    }

    // p1 已占用 count=1，5 次亲和命中不消耗计数，因此再走 3 次 (count=2,3,4) 选 f0，第 5 次 (count=5) 探测 f1
    for (let i = 0; i < 3; i++) {
      expect(r.planRoute({ targetId: 'fast', strategy: 'fast', affinityMode: 'off', candidates: cands, ctx: baseCtx }).ordered[0]!.id).toBe('f0')
    }
    const probe5 = r.planRoute({ targetId: 'fast', strategy: 'fast', affinityMode: 'off', candidates: cands, ctx: baseCtx }).ordered[0]!.id
    expect(probe5).toBe('f1')
    r.recordSuccess('f1', 108, 100, now)

    for (let i = 0; i < 4; i++) {
      expect(r.planRoute({ targetId: 'fast', strategy: 'fast', affinityMode: 'off', candidates: cands, ctx: baseCtx }).ordered[0]!.id).toBe('f1')
    }
    const probe10 = r.planRoute({ targetId: 'fast', strategy: 'fast', affinityMode: 'off', candidates: cands, ctx: baseCtx }).ordered[0]!.id
    expect(probe10).toBe('f2')
    r.recordSuccess('f2', 100, 100, now)

    // f1(108ms) <= 100*1.1(110ms)，10% 带宽内保持原序 f1 在前，避免抖动切换
    const bandPlan = r.planRoute({ targetId: 'fast', strategy: 'fast', affinityMode: 'off', candidates: cands, ctx: baseCtx })
    expect(bandPlan.ordered.map(c => c.id)).toEqual(['f1', 'f2', 'f0'])

    // 1h 过期后重新变回 unmeasured，第 5 次会再次轮转探测
    now += 3_600_001
    for (let i = 0; i < 4; i++) {
      expect(r.planRoute({ targetId: 'fast', strategy: 'fast', affinityMode: 'off', candidates: cands, ctx: baseCtx }).ordered[0]!.id).toBe('f0')
    }
    // fastProbeCursor=2 -> 2 % 3 = 2 (探测 f2)
    expect(r.planRoute({ targetId: 'fast', strategy: 'fast', affinityMode: 'off', candidates: cands, ctx: baseCtx }).ordered[0]!.id).toBe('f2')
    r.recordSuccess('f2', 100, 100, now)
    for (let i = 0; i < 4; i++) {
      expect(r.planRoute({ targetId: 'fast', strategy: 'fast', affinityMode: 'off', candidates: cands, ctx: baseCtx }).ordered[0]!.id).toBe('f2')
    }
    // unmeasured=[f0,f1], fastProbeCursor=3 -> 3 % 2 = 1 (探测 f1)
    expect(r.planRoute({ targetId: 'fast', strategy: 'fast', affinityMode: 'off', candidates: cands, ctx: baseCtx }).ordered[0]!.id).toBe('f1')

    // measured=0 冷并发场景：1..4 走 unmeasured[0]，第 5/10 次轮转 probeCursor
    const rc = new ModelRouter(() => now)
    const coldPicks: string[] = []
    for (let i = 0; i < 10; i++) {
      coldPicks.push(rc.planRoute({ targetId: 'fast-cold', strategy: 'fast', affinityMode: 'off', candidates: cands, ctx: baseCtx }).ordered[0]!.id)
    }
    expect(coldPicks).toEqual(['f0', 'f0', 'f0', 'f0', 'f0', 'f0', 'f0', 'f0', 'f0', 'f1'])
  })

  it('R3, R4, R5: 400 客户端参数/上下文短路为 final，404 model_not_found 切换，负数 Retry-After 返回 null', () => {
    expect(classifyUpstreamFailure(400, {}, '{"error":{"code":"context_length_exceeded","message":"token limit reached"}}', 0).action).toBe('final')
    expect(classifyUpstreamFailure(400, {}, '{"error":"请求超出模型上下文长度上限"}', 0).action).toBe('final')
    expect(classifyUpstreamFailure(400, {}, '{"error":"prompt is too long"}', 0).action).toBe('final')
    expect(classifyUpstreamFailure(400, {}, '{"error":"For model claude-sonnet-4-6, temperature is invalid"}', 0).action).toBe('final')
    expect(classifyUpstreamFailure(400, {}, '{"error":"For model claude-sonnet-4-6, max_tokens is invalid"}', 0).action).toBe('final')
    expect(classifyUpstreamFailure(422, {}, '{"error":"messages cannot be empty"}', 0).action).toBe('final')

    expect(classifyUpstreamFailure(429, {}, '{"error":"resource_exhausted"}', 0)).toMatchObject({ action: 'switch', kind: 'rate' })
    expect(classifyUpstreamFailure(404, {}, '{"error":{"code":"model_not_found"}}', 0)).toMatchObject({ action: 'switch', kind: 'transient', cooldownMs: 5_000 })
    expect(classifyUpstreamFailure(400, {}, '{"error":"The model you requested does not exist"}', 0)).toMatchObject({ action: 'switch', kind: 'transient', cooldownMs: 5_000 })
    expect(classifyUpstreamFailure(400, {}, '{"error":"model gpt-9 doesn\'t exist"}', 0)).toMatchObject({ action: 'switch', kind: 'transient', cooldownMs: 5_000 })
    expect(classifyUpstreamFailure(400, {}, '{"error":"model gpt-9 is invalid"}', 0)).toMatchObject({ action: 'switch', kind: 'transient', cooldownMs: 5_000 })
    expect(classifyUpstreamFailure(404, {}, 'Not Found', 0).action).toBe('final')

    expect(cooldownFromHeaders({ 'retry-after': '-5' })).toBeNull()
    expect(cooldownFromHeaders({ 'retry-after': '-1.5' })).toBeNull()
    expect(classifyUpstreamFailure(429, { 'retry-after': '-5' }, 'rl', 0)).toMatchObject({ action: 'switch', kind: 'rate', cooldownMs: RATE_BACKOFF_BASE_MS, fromHeaders: false })
  })

  it('R6, R7a, R7b: 并发 502->402 升格信用冷却、冷却中重发失败递增 strikes、同毫秒 sentAt 不误清冷却', () => {
    let now = 5_000_000
    const r = new ModelRouter(() => now)
    const t0 = now
    now = t0 + 50
    r.recordFail('c1', classifyUpstreamFailure(502, {}, 'bad gw', 0, now), 502, '502', t0)
    now = t0 + 100
    r.recordFail('c1', classifyUpstreamFailure(402, {}, 'insufficient balance', 1, now), 402, '402', t0)
    const s1 = r.getStatesSnapshot(now)['c1']!
    expect(s1.strikes).toBe(1)
    expect(s1.cooldownKind).toBe('credit')
    expect(s1.cooldownUntil).toBe(now + CREDIT_COOLDOWN_MS)

    // 逆序 (402 -> 并发 502) 不降级冷却时长或 kind
    now = t0 + 120
    r.recordFail('c1', classifyUpstreamFailure(502, {}, 'bad gw', 1, now), 502, '502', t0)
    const s2 = r.getStatesSnapshot(now)['c1']!
    expect(s2.cooldownKind).toBe('credit')
    expect(s2.cooldownUntil).toBe(t0 + 100 + CREDIT_COOLDOWN_MS)

    // 全池冷却回退期间的新请求 (sentAt > lastFailAt) 再次失败时应递增 strikes
    const sentFallback = now + 500
    now = sentFallback + 100
    r.recordFail('c1', classifyUpstreamFailure(429, {}, 'rate', s2.strikes, now), 429, '429', sentFallback)
    expect(r.getStatesSnapshot(now)['c1']!.strikes).toBe(2)

    // 同毫秒 sentAt === lastFailAt 成功不可清除刚记录的冷却；仅严格晚于 lastFailAt 的成功才清除
    const eqRouter = new ModelRouter(() => now)
    eqRouter.recordFail('c2', classifyUpstreamFailure(429, {}, 'rl', 0, now), 429, 'rl', now)
    eqRouter.recordSuccess('c2', 10, 50, now)
    expect(eqRouter.getStatesSnapshot(now)['c2']!.coolingMs).toBeGreaterThan(0)
    eqRouter.recordSuccess('c2', 10, 50, now + 1)
    expect(eqRouter.getStatesSnapshot(now)['c2']!.coolingMs).toBe(0)
    expect(eqRouter.getStatesSnapshot(now)['c2']!.strikes).toBe(0)
  })

  it('R8: inspectRequestContext 支持子代理请求头隔离并排除 Gemini role=model 干扰 firstWords', () => {
    const cSub1 = inspectRequestContext({ 'x-session-id': 's1', 'x-claude-code-agent-id': 'sub-a' }, { messages: [{ role: 'user', content: 'same' }] })
    const cSub2 = inspectRequestContext({ 'x-session-id': 's1', 'x-openai-subagent': 'sub-b' }, { messages: [{ role: 'user', content: 'same' }] })
    const cMain = inspectRequestContext({ 'x-session-id': 's1' }, { messages: [{ role: 'user', content: 'same' }] })
    expect(cSub1.sessionKey).toMatch(/^s1:sub-a\|/)
    expect(cSub2.sessionKey).toMatch(/^s1:sub-b\|/)
    expect(cMain.sessionKey).toMatch(/^s1\|/)
    expect(new Set([cSub1.sessionKey, cSub2.sessionKey, cMain.sessionKey]).size).toBe(3)

    const gemA = inspectRequestContext({ 'x-session-id': 'g1' }, {
      contents: [
        { role: 'model', parts: [{ text: 'system greeting' }] },
        { role: 'user', parts: [{ text: 'task alpha' }] },
        { role: 'function', parts: [{ functionResponse: { name: 'ls', response: {} } }] },
      ],
    })
    const gemB = inspectRequestContext({ 'x-session-id': 'g1' }, {
      contents: [
        { role: 'model', parts: [{ text: 'system greeting' }] },
        { role: 'user', parts: [{ text: 'task beta' }] },
      ],
    })
    expect(gemA.withinTurn).toBe(true)
    expect(gemB.withinTurn).toBe(false)
    expect(gemA.sessionKey).not.toBe(gemB.sessionKey)
  })
})
