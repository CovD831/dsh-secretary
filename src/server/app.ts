/** v3 完整后端组装入口：一键拉起 SecretaryHost + 内置与自建热插拔 ModuleManager + RuleDecisionOracle + 记忆/工作区/评估 HTTP/SSE 控制面。 */
import { existsSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createEvalRoutes, RuleDecisionOracle } from '../eval/index.ts'
import { buildModuleSecretaryTools, createModuleRoutes, ModuleManager } from '../modules/index.ts'
import type { Settings } from '../policy.ts'
import { SecretaryHost } from '../runtime/secretary-host.ts'
import { SecretaryHttpServer } from './http-server.ts'
import { createMemoryRoutes } from './memory-routes.ts'
import { createStage4Routes } from './stage4-routes.ts'
import { createStage6bRoutes } from './stage6b-routes.ts'
import { createWebStaticRoute } from './web-static.ts'
import { createWorkspaceExtrasRoutes } from './workspace-extras.ts'

export interface BackendAppOptions {
  readonly stateDir: string
  readonly moduleDirs?: readonly string[]
  readonly builtinModuleDirs?: readonly string[]
  readonly includeBuiltinDeposits?: boolean
  readonly webDir?: string
  readonly initialSettings?: Partial<Settings>
  readonly now?: () => Date
  readonly onError?: (err: unknown) => void
}

export interface BackendApp {
  readonly host: SecretaryHost
  readonly modules: ModuleManager
  readonly oracle: RuleDecisionOracle
  readonly server: SecretaryHttpServer
  start(port?: number): Promise<number>
  close(): Promise<void>
}

export function resolveDefaultDepositsDir(): string | undefined {
  const selfDir = dirname(fileURLToPath(import.meta.url))
  const candidates = [resolve(selfDir, '../deposits'), resolve(selfDir, '../../deposits'), resolve(process.cwd(), 'deposits')]
  return candidates.find(dir => existsSync(dir))
}

export async function createBackendApp(options: BackendAppOptions): Promise<BackendApp> {
  const stateDir = resolve(options.stateDir)
  const defaultModDir = join(stateDir, 'modules')
  mkdirSync(defaultModDir, { recursive: true })
  const moduleDirs = [defaultModDir, ...(options.moduleDirs ?? [])]

  const wantBuiltins = options.includeBuiltinDeposits ?? (options.moduleDirs === undefined)
  const defaultDepositsDir = wantBuiltins ? resolveDefaultDepositsDir() : undefined
  const builtinModuleDirs = options.builtinModuleDirs
    ?? (defaultDepositsDir ? [defaultDepositsDir] : [])

  let modules: ModuleManager | undefined
  let oracle: RuleDecisionOracle | undefined

  const host = await SecretaryHost.create({
    stateDir,
    ...(options.initialSettings ? { initialSettings: options.initialSettings } : {}),
    ...(options.now ? { now: options.now } : {}),
    getExtraExtensions: ctx => modules
      ? modules.buildBindings({
        mode: ctx.mode,
        ...(ctx.taskId ? { taskId: ctx.taskId } : {}),
        workDir: ctx.workDir,
        ...(ctx.declaredPaths ? { declaredPaths: ctx.declaredPaths } : {}),
        ...(ctx.taskPrompt !== undefined ? { taskPrompt: ctx.taskPrompt } : {}),
        ...(ctx.runDiffReview ? { runDiffReview: ctx.runDiffReview } : {}),
      }).inlineExtensions
      : [],
    getExtraExtensionPaths: () => modules ? modules.buildBindings({ mode: 'coding' }).tsExtensionPaths : [],
    getExtraSkillPaths: () => modules ? modules.buildBindings({ mode: 'coding' }).skillPaths : [],
    getExtraSecretaryTools: () => buildModuleSecretaryTools(() => modules),
    getRiskOracle: () => oracle,
  })

  modules = new ModuleManager({
    moduleDirs,
    builtinModuleDirs,
    store: host.store,
    appender: host.appender,
    ...(options.now ? { now: options.now } : {}),
  })
  oracle = new RuleDecisionOracle({
    store: host.store,
    appender: host.appender,
    ...(options.now ? { now: options.now } : {}),
  })
  await modules.reload()

  const server = new SecretaryHttpServer({
    host,
    extraRoutes: [
      createMemoryRoutes(host),
      createWorkspaceExtrasRoutes(host),
      createModuleRoutes(modules),
      createEvalRoutes(host, modules),
      createStage4Routes(host),
      createStage6bRoutes(host, { modules }),
      createWebStaticRoute(options.webDir ? { webDir: options.webDir } : undefined),
    ],
    ...(options.onError ? { onError: options.onError } : {}),
  })

  return {
    host,
    modules,
    oracle,
    server,
    start: (port = 0) => server.start(port),
    close: async () => {
      await server.close()
      await host.close()
    },
  }
}
