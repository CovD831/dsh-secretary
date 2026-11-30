/** BYOK 模型接口管理与本机原生目录选择/安全初始化 HTTP 路由（仅回环同源可用）。 */
import { z } from 'zod'
import type { Api, ApiResponse } from './api.ts'
import { deleteByokProvider, listByokProviders, probeByokConnectivity, testByokProvider, updateSubagentModels, upsertByokProvider } from './byok-providers.ts'
import type { HttpHost } from './http.ts'
import type { GovernanceRouteInput } from './http-governance.ts'
import { initLocalGitRepo, pickLocalDirectory, probeWorkspaceDirectory } from './system-dialog.ts'

export type SystemProviderRouteKeys =
  | 'GET providers'
  | 'POST providers/test'
  | 'POST providers/probe'
  | 'PUT providers/:id'
  | 'DELETE providers/:id'
  | 'PUT providers-subagent'
  | 'POST system/pick-directory'
  | 'POST system/probe-directory'
  | 'POST system/init-git-repo'

const ApiProtocolSchema = z.enum(['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai'])

const TestProviderBody = z.object({
  providerId: z.string().trim().min(1).max(60).optional(),
  api: ApiProtocolSchema.default('openai-completions'),
  baseURL: z.string().trim().min(1).max(500),
  apiKey: z.string().max(500).optional(),
}).strict()

const ProbeProviderBody = TestProviderBody.extend({
  modelId: z.string().trim().min(1).max(200),
}).strict()

const ModelItemBody = z.object({
  id: z.string().trim().min(1).max(200),
  name: z.string().trim().min(1).max(200).optional(),
  reasoningEfforts: z.record(z.string(), z.string()).optional(),
}).strict()

const UpsertProviderBody = z.object({
  displayName: z.string().trim().min(1).max(120).optional(),
  presetId: z.string().trim().min(1).max(60).optional(),
  api: ApiProtocolSchema,
  baseURL: z.string().trim().min(1).max(500),
  apiKey: z.string().max(500).optional(),
  models: z.array(ModelItemBody).min(1).max(100),
  setAsDefault: z.boolean().optional(),
  defaultModel: z.string().trim().min(1).max(200).optional(),
  executorModel: z.string().trim().min(1).max(200).optional(),
}).strict()

const SubagentModelsBody = z.object({
  enabled: z.boolean(),
  allowedModels: z.array(z.object({
    provider: z.string().trim().min(1).max(60),
    model: z.string().trim().min(1).max(200),
  }).strict()).max(100),
}).strict()

const PickDirBody = z.object({
  prompt: z.string().trim().min(1).max(200).optional(),
  defaultPath: z.string().trim().min(1).max(500).optional(),
}).strict()

const PathBody = z.object({
  path: z.string().trim().min(1).max(1000),
}).strict()

export function systemAndProviderRoutes(
  runtime: HttpHost,
  fail400: (msg: string) => never,
): { [K in SystemProviderRouteKeys]: (input: GovernanceRouteInput<K>) => ApiResponse<K> | Promise<ApiResponse<K>> } {
  const existingWorkspaceIds = () => (runtime.store.settings().workspaces ?? []).map(w => w.id)
  return {
    'GET providers': () => listByokProviders(runtime.context),
    'POST providers/test': async ({ body }) => testByokProvider(runtime.context, TestProviderBody.parse(await body())),
    'POST providers/probe': async ({ body }) => probeByokConnectivity(runtime.context, ProbeProviderBody.parse(await body())),
    'PUT providers/:id': async ({ params, body }) => {
      const parsed = UpsertProviderBody.parse(await body())
      try {
        return await upsertByokProvider(runtime.context, runtime.store, runtime.settings, {
          id: params.id,
          api: parsed.api,
          baseURL: parsed.baseURL,
          models: parsed.models.map(m => ({
            id: m.id, name: m.name ?? m.id, ...(m.reasoningEfforts ? { reasoningEfforts: m.reasoningEfforts } : {}),
          })),
          ...(parsed.displayName ? { displayName: parsed.displayName } : {}),
          ...(parsed.presetId ? { presetId: parsed.presetId } : {}),
          ...(parsed.apiKey !== undefined ? { apiKey: parsed.apiKey } : {}),
          ...(parsed.setAsDefault !== undefined ? { setAsDefault: parsed.setAsDefault } : {}),
          ...(parsed.defaultModel ? { defaultModel: parsed.defaultModel } : {}),
          ...(parsed.executorModel ? { executorModel: parsed.executorModel } : {}),
        })
      } catch (err) {
        fail400(err instanceof Error ? err.message : String(err))
      }
    },
    'DELETE providers/:id': async ({ params }) => {
      try { return await deleteByokProvider(runtime.context, params.id) }
      catch (err) { fail400(err instanceof Error ? err.message : String(err)) }
    },
    'PUT providers-subagent': async ({ body }) => {
      try { return await updateSubagentModels(runtime.context, SubagentModelsBody.parse(await body())) }
      catch (err) { fail400(err instanceof Error ? err.message : String(err)) }
    },
    'POST system/pick-directory': async ({ body }) => {
      const raw = await body().catch(() => ({}))
      const parsed = PickDirBody.parse(raw ?? {})
      return pickLocalDirectory({ ...parsed, existingIds: existingWorkspaceIds() })
    },
    'POST system/probe-directory': async ({ body }) => {
      const parsed = PathBody.parse(await body())
      return probeWorkspaceDirectory(parsed.path, existingWorkspaceIds())
    },
    'POST system/init-git-repo': async ({ body }) => {
      const parsed = PathBody.parse(await body())
      try { return await initLocalGitRepo(parsed.path, existingWorkspaceIds()) }
      catch (err) { fail400(err instanceof Error ? err.message : String(err)) }
    },
  }
}
