/** 上架/发布前媒体与文案预览拍板工具：截屏持久化、生成 Feed 预览卡、强制单次审批与人工微调接力。 */
import { randomUUID } from 'node:crypto'
import { mkdirSync, rmSync } from 'node:fs'
import { basename, join } from 'node:path'
import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import type { PublicEgoAccountView } from './accounts.ts'
import type { EgoBrowserWorkerToolsDeps } from './tools.ts'

export interface EgoAuditEntry {
  readonly toolName: string; readonly action: string; readonly spaceName: string
  readonly accountId?: string; readonly url?: string; readonly approved: boolean; readonly ok: boolean
  readonly reason?: string; readonly error?: string
}

export function createEgoAuditRecorder(deps: Pick<EgoBrowserWorkerToolsDeps, 'appender' | 'now' | 'taskId' | 'workspaceId'>, scrub: (s: string) => string) {
  return (entry: EgoAuditEntry) => {
    deps.appender?.append({
      id: `ego:${entry.toolName}:${randomUUID().slice(0, 10)}`, at: (deps.now?.() ?? new Date()).toISOString(),
      stream: `ticket:${deps.taskId}`, type: 'ego.high_risk_action', source: { kind: 'system', ref: 'ego-browser' },
      evidence: [], taint: 'untrusted',
      payload: {
        taskId: deps.taskId, ...(deps.workspaceId ? { workspaceId: deps.workspaceId } : {}),
        toolName: entry.toolName, action: entry.action, spaceName: entry.spaceName,
        ...(entry.accountId ? { accountId: entry.accountId } : {}), ...(entry.url ? { url: scrub(entry.url) } : {}),
        approved: entry.approved, ok: entry.ok, ...(entry.reason ? { reason: scrub(entry.reason) } : {}), ...(entry.error ? { error: scrub(entry.error) } : {}),
      },
    })
  }
}

export interface EgoStageHelpers {
  readonly resolveSpaceTarget: (p: { readonly account?: string; readonly slug?: string }) => { readonly spaceName: string; readonly account?: PublicEgoAccountView }
  readonly scrub: (text: string) => string
  readonly safeErr: (err: unknown) => { content: Array<{ type: 'text'; text: string }>; details: Record<string, unknown>; isError: boolean }
  readonly okJson: (payload: Record<string, unknown>, extraText?: string) => { content: Array<{ type: 'text'; text: string }>; details: Record<string, unknown> }
  readonly failJson: (error: string) => { content: Array<{ type: 'text'; text: string }>; details: Record<string, unknown>; isError: boolean }
  readonly runWithSingleApproval: (deps: EgoBrowserWorkerToolsDeps, input: {
    readonly toolName: string; readonly question: string; readonly reason: string; readonly inputSummary?: string; readonly signal?: AbortSignal
  }) => Promise<{ readonly approved: boolean; readonly note?: string }>
  readonly recordAudit?: (entry: EgoAuditEntry) => void
}

export function buildEgoStagePublishTool(deps: EgoBrowserWorkerToolsDeps, h: EgoStageHelpers): ToolDefinition {
  return defineTool({
    name: 'ego_stage_publish',
    label: 'Stage Publish Draft & Wait Approval',
    description: '点击最终发布/上架按钮前调用：截取当前草稿页面预览图并在总秘工作台生成「上架前预览拍板卡」，经老板单次批准后再点击发布（拒绝并填"微调"可转交浏览器人工接管）。',
    parameters: Type.Object({
      title: Type.String({ description: '拟发布作品或商品标题' }),
      summary: Type.String({ description: '拟发布正文文案、标签或价格摘要' }),
      account: Type.Optional(Type.String({ description: '持久账号工位 ID（如 xhs-main）' })),
      slug: Type.Optional(Type.String()),
      tab: Type.Optional(Type.String()),
      mediaFiles: Type.Optional(Type.Array(Type.String())),
      publishTarget: Type.Optional(Type.String({ description: '可选：页面发布/提交按钮选择器或 @ref，老板批准后自动点击完成发布' })),
    }),
    execute: async (_id, params, signal) => {
      try {
        const sig = signal ?? deps.signal
        const target = h.resolveSpaceTarget(params)
        const nowIso = new Date().toISOString()
        let shotFile: string | undefined, shotAbs: string | undefined, checkedUrl: URL

        if (deps.stateDir) {
          const dir = join(deps.stateDir, 'browser-checks')
          mkdirSync(dir, { recursive: true, mode: 0o700 })
          shotFile = `ops-${randomUUID().slice(0, 12)}.png`
          shotAbs = join(dir, shotFile)
          const res = await deps.runner.execute('screenshot', { spaceName: target.spaceName, path: shotAbs, ...(params.tab ? { tab: params.tab } : {}) }, sig)
          try { checkedUrl = await deps.runner.enforceUrlSafety(target.spaceName, res.url, res.tab, sig) }
          catch (ssrfErr) { rmSync(shotAbs, { force: true }); throw ssrfErr }
        } else {
          const res = await deps.runner.execute('snapshot', { spaceName: target.spaceName, ...(params.tab ? { tab: params.tab } : {}) }, sig)
          checkedUrl = await deps.runner.enforceUrlSafety(target.spaceName, res.url, res.tab, sig)
        }

        const cleanTitle = h.scrub(params.title.trim()).slice(0, 140) || '待上架草稿'
        const cleanSummary = h.scrub(params.summary.trim()).slice(0, 600)
        const cleanMedia = (params.mediaFiles ?? []).slice(0, 6).map(f => h.scrub(basename(String(f)))).filter(Boolean)
        if (target.account) {
          deps.accounts?.patchRuntimeState(target.account.id, {
            lastUrl: checkedUrl.toString(), ...(shotFile ? { lastScreenshotFile: shotFile } : {}), lastUsedAt: nowIso,
          })
        }

        deps.appendFeed?.({
          id: `ops-draft-${deps.taskId}-${Date.now().toString(36)}`, at: nowIso, role: 'system', kind: 'delivery',
          taskId: deps.taskId, text: `【待上架预览】${target.account ? `${target.account.name}：` : ''}${cleanTitle}`,
          meta: {
            opsDraft: {
              ...(target.account ? { accountId: target.account.id, accountName: target.account.name, platform: target.account.platform } : { platform: 'custom' }),
              spaceName: target.spaceName, title: cleanTitle, summary: cleanSummary, mediaFiles: cleanMedia,
              pageUrl: checkedUrl.toString(), ...(shotFile ? { screenshotUrl: `/api/browser-checks/${shotFile}` } : {}),
              hasPublishTarget: Boolean(params.publishTarget?.trim()),
            },
          },
        })

        const approval = await h.runWithSingleApproval(deps, {
          toolName: 'ego_stage_publish',
          question: `确认发布草稿「${cleanTitle}」${target.account ? `（账号：${target.account.name}）` : ''}？拒绝并填"微调"可转交浏览器窗口调整`,
          reason: '外部平台发布/上架前强制人工预览拍板',
          inputSummary: `${cleanTitle} @ ${checkedUrl.toString()}`,
          signal: sig,
        })

        if (!approval.approved) {
          if (approval.note && /微调|接管|手动|handoff/i.test(approval.note)) {
            await deps.runner.execute('handoff', { spaceName: target.spaceName }, sig)
            h.recordAudit?.({ toolName: 'ego_stage_publish', action: 'handoff', spaceName: target.spaceName, accountId: target.account?.id, url: checkedUrl.toString(), approved: false, ok: false, reason: cleanTitle, error: 'handoff' })
            return h.failJson('老板选择在真实浏览器窗口人工微调草稿，已移交控制权')
          }
          h.recordAudit?.({ toolName: 'ego_stage_publish', action: 'stage_publish', spaceName: target.spaceName, accountId: target.account?.id, url: checkedUrl.toString(), approved: false, ok: false, reason: cleanTitle, error: approval.note ?? 'rejected' })
          return h.failJson(`老板暂缓或拒绝了本次上架发布${approval.note ? `：${h.scrub(approval.note)}` : ''}`)
        }

        const pubTarget = params.publishTarget?.trim()
        if (pubTarget) {
          const actRes = await deps.runner.execute('act', {
            spaceName: target.spaceName, action: 'click', target: pubTarget, ...(params.tab ? { tab: params.tab } : {}),
          }, sig)
          const postUrl = await deps.runner.enforceUrlSafety(target.spaceName, actRes.url, actRes.tab, sig)
          if (target.account) deps.accounts?.patchRuntimeState(target.account.id, { lastUrl: postUrl.toString(), lastUsedAt: new Date().toISOString() })
          h.recordAudit?.({ toolName: 'ego_stage_publish', action: 'publish', spaceName: target.spaceName, accountId: target.account?.id, url: postUrl.toString(), approved: true, ok: true, reason: cleanTitle })
          return h.okJson({
            ok: true, spaceName: target.spaceName, published: true, url: postUrl.toString(),
            ...(shotFile ? { screenshotFile: shotFile } : {}),
          }, deps.runner.formatSnapshot(String(actRes.data?.snapshot ?? '')))
        }
        h.recordAudit?.({ toolName: 'ego_stage_publish', action: 'stage_publish', spaceName: target.spaceName, accountId: target.account?.id, url: checkedUrl.toString(), approved: true, ok: true, reason: cleanTitle })
        return h.okJson({
          ok: true, spaceName: target.spaceName, stagedApproved: true, url: checkedUrl.toString(),
          ...(shotFile ? { screenshotFile: shotFile } : {}),
        })
      } catch (err) { return h.safeErr(err) }
    },
  })
}
