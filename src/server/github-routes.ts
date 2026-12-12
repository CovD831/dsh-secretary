/** 工作区 GitHub 只读聚合、安全 Spawn 隔离工位与 CI 失败回喂路由。 */
import type { ConnectorGateway } from '../runtime/connectors/gateway.ts'
import type { DirectThreadManager } from '../runtime/direct-threads/index.ts'
import {
  fetchWorkspaceGitHubOverview,
  formatUntrustedCiFailurePrompt,
  formatUntrustedIssuePrompt,
  resolveWorkspaceGitHubRepo,
  type GitHubCheckItem,
} from '../runtime/github-tracker.ts'
import type { SecretaryHost } from '../runtime/secretary-host.ts'
import type { ExtraRouteHandler } from './http-server.ts'

export interface GitHubRoutesOptions {
  readonly execGh?: (args: readonly string[], cwd: string) => Promise<string>
  readonly resolveRepo?: (dir: string) => Promise<string | undefined>
}

const httpErr = (statusCode: number, msg: string) => Object.assign(new Error(msg), { statusCode })
const optStr = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined)

function safeDecode(raw: string): string {
  try { return decodeURIComponent(raw) } catch { throw httpErr(400, 'URL 参数编码非法') }
}

function sendCaught(sendJson: (status: number, body: unknown) => void, err: unknown): void {
  if (err instanceof SyntaxError) { sendJson(400, { error: `JSON 请求体格式非法：${err.message}` }); return }
  const rec = err && typeof err === 'object' ? (err as { statusCode?: unknown }) : undefined
  const status = typeof rec?.statusCode === 'number' && rec.statusCode >= 400 && rec.statusCode < 600 ? rec.statusCode : 500
  sendJson(status, { error: err instanceof Error ? err.message : String(err) })
}

function parseFailedChecks(raw: unknown): GitHubCheckItem[] {
  if (!Array.isArray(raw)) throw httpErr(400, 'failedChecks 必须为数组')
  return raw.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object')).map(c => ({
    name: String(c.name ?? ''),
    status: String(c.status ?? ''),
    conclusion: typeof c.conclusion === 'string' ? c.conclusion : null,
    ...(typeof c.detailsUrl === 'string' && c.detailsUrl ? { detailsUrl: c.detailsUrl } : {}),
  }))
}

export function createGitHubRoutes(
  host: SecretaryHost,
  threads: DirectThreadManager,
  connectors: ConnectorGateway,
  opts?: GitHubRoutesOptions,
): ExtraRouteHandler {
  const resolveRepo = opts?.resolveRepo ?? resolveWorkspaceGitHubRepo

  return async (req, _res, url, readJson, sendJson) => {
    const method = (req.method ?? 'GET').toUpperCase()
    const path = url.pathname

    try {
      const overviewMatch = /^\/api\/workspaces\/([^/]+)\/github$/.exec(path)
      if (method === 'GET' && overviewMatch?.[1]) {
        const wsId = safeDecode(overviewMatch[1])
        const ws = host.getSettings().workspaces.find(w => w.id === wsId)
        if (!ws) throw httpErr(404, `找不到工作区: ${wsId}`)
        const refresh = url.searchParams.get('refresh') === '1' || url.searchParams.get('refresh') === 'true'
        const overview = await fetchWorkspaceGitHubOverview({
          workspace: ws,
          connectors,
          refresh,
          execGh: opts?.execGh,
          resolveRepo: opts?.resolveRepo,
        })
        sendJson(200, overview)
        return true
      }

      const spawnMatch = /^\/api\/workspaces\/([^/]+)\/github\/spawn$/.exec(path)
      if (method === 'POST' && spawnMatch?.[1]) {
        const wsId = safeDecode(spawnMatch[1])
        const ws = host.getSettings().workspaces.find(w => w.id === wsId)
        if (!ws) throw httpErr(404, `找不到工作区: ${wsId}`)
        const b = await readJson<Record<string, unknown>>()
        const issueNumber = typeof b.issueNumber === 'number' && Number.isInteger(b.issueNumber) && b.issueNumber > 0 ? b.issueNumber : 0
        const title = optStr(b.title)
        if (!issueNumber || !title) throw httpErr(400, '需要有效的正整数 issueNumber 与非空 title')
        const repo = (await resolveRepo(ws.repository)) ?? ws.id
        const thread = await threads.create({
          title: `#${issueNumber} ${title.slice(0, 50)}`,
          workspaceId: ws.id,
          editMode: 'worktree',
        })
        const prompt = formatUntrustedIssuePrompt(repo, {
          number: issueNumber,
          title,
          body: typeof b.body === 'string' ? b.body : undefined,
          htmlUrl: optStr(b.htmlUrl),
        })
        if (b.autoSend === true) {
          await threads.sendMessage(thread.id, { text: prompt, delivery: 'auto' })
        }
        sendJson(201, { thread, prompt })
        return true
      }

      const feedCiMatch = /^\/api\/threads\/([^/]+)\/github\/feed-ci$/.exec(path)
      if (method === 'POST' && feedCiMatch?.[1]) {
        const threadId = safeDecode(feedCiMatch[1])
        const th = threads.get(threadId)
        if (!th) throw httpErr(404, `未找到线程: ${threadId}`)
        const b = await readJson<Record<string, unknown>>()
        const prNumber = typeof b.prNumber === 'number' && Number.isInteger(b.prNumber) && b.prNumber > 0 ? b.prNumber : 0
        const prTitle = optStr(b.prTitle)
        if (!prNumber || !prTitle) throw httpErr(400, '需要有效的正整数 prNumber 与非空 prTitle')
        const failedChecks = parseFailedChecks(b.failedChecks)
        const ws = host.getSettings().workspaces.find(w => w.id === th.workspaceId)
        const repo = ws ? ((await resolveRepo(ws.repository)) ?? ws.id) : (th.workspaceId ?? 'github')
        const prompt = formatUntrustedCiFailurePrompt(repo, {
          number: prNumber,
          title: prTitle,
          htmlUrl: optStr(b.htmlUrl),
        }, failedChecks)
        const sent = b.autoSend === true
        if (sent) {
          await threads.sendMessage(th.id, { text: prompt, delivery: 'auto' })
        }
        sendJson(200, { ok: true, prompt, sent })
        return true
      }

      return false
    } catch (err) {
      sendCaught(sendJson, err)
      return true
    }
  }
}
