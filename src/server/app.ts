/** v3 完整后端组装入口：一键拉起 SecretaryHost + 三档热插拔 ModuleManager + RuleDecisionOracle + HTTP/SSE 控制面。 */
import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createEvalRoutes, RuleDecisionOracle } from '../eval/index.ts'
import { createModuleRoutes, ModuleManager } from '../modules/index.ts'
import type { Settings } from '../policy.ts'
import { SecretaryHost } from '../runtime/secretary-host.ts'
import { SecretaryHttpServer } from './http-server.ts'
import { createWebStaticRoute } from './web-static.ts'

export interface BackendAppOptions {
  readonly stateDir: string
  readonly moduleDirs?: readonly string[]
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

export async function createBackendApp(options: BackendAppOptions): Promise<BackendApp> {
  const stateDir = resolve(options.stateDir)
  const defaultModDir = join(stateDir, 'modules')
  mkdirSync(defaultModDir, { recursive: true })
  const moduleDirs = [defaultModDir, ...(options.moduleDirs ?? [])]

  let modules: ModuleManager | undefined
  let oracle: RuleDecisionOracle | undefined

  const host = await SecretaryHost.create({
    stateDir,
    ...(options.initialSettings ? { initialSettings: options.initialSettings } : {}),
    ...(options.now ? { now: options.now } : {}),
    getExtraExtensions: ctx => modules
      ? modules.buildBindings({ ...(ctx.taskId ? { taskId: ctx.taskId } : {}), workDir: ctx.workDir }).inlineExtensions
      : [],
    getExtraExtensionPaths: () => modules ? modules.buildBindings().tsExtensionPaths : [],
    getExtraSkillPaths: () => modules ? modules.buildBindings().skillPaths : [],
    getRiskOracle: () => oracle,
  })

  modules = new ModuleManager({
    moduleDirs,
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
      createModuleRoutes(modules),
      createEvalRoutes(host, modules),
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
