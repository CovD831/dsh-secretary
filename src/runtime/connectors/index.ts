export * from './presets.ts'
export {
  computeKeyFingerprint, ConnectorVault, createMacKeychainKeyProvider, maskSecret, scrubSecretsFromText,
  VaultLockedError, type KeychainExecFn, type VaultKeyProvider, type VaultKeySource, type VaultLockState,
} from './vault.ts'
export { ConnectorGateway, type ConnectorCallContext, type ConnectorGatewayDeps, type PreparedConnectorHttpCall } from './gateway.ts'
export { ConnectorProxyServer, type ConnectorProxyOptions, type ConnectorProxyScope } from './proxy.ts'
export {
  acquireConnectorProxyLease, buildConnectorProxyHint, createSecretScrubStream,
  mergeEnvWithProxyLease, resolvePromptCard, type ConnectorProxyLease,
} from './proxy-helpers.ts'
export { buildConnectorSecretaryTools, buildConnectorWorkerTools } from './tools.ts'
export { execSshConnector, formatSecretMask, isReadonlySshCommand, probeSshConnector, type SpawnLike } from './ssh-exec.ts'
