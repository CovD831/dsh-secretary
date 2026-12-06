export type {
  LoadedModuleInfo,
  ModuleInvocationMetric,
  ModuleKind,
  ModuleRuntimeBindings,
  ModuleRuntimeCapability,
  ModuleStage,
  OpenHookName,
  SidecarHookInput,
  SidecarHookResult,
  SidecarManifest,
} from './types.ts'
export { buildModuleBindings, type BindableModule, type BuildBindingsInput } from './bindings.ts'
export { buildDepositExtension, classifyDepositCapability, type DepositCapabilityInfo } from './deposit-runtime.ts'
export {
  createDeclarativeGuardModule, createPlaybookModule, normalizeModuleId,
  type CreateGuardInput, type CreateGuardResult, type CreatePlaybookInput,
} from './depositor.ts'
export { invokeSidecarHook } from './sidecar.ts'
export { ModuleManager, type ModuleManagerOptions } from './loader.ts'
export { createModuleRoutes } from './routes.ts'
export { buildModuleSecretaryTools } from './secretary-module-tools.ts'
