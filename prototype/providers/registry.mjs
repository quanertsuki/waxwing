// Deprecated 0.1 compatibility wrapper. Provider discovery and adapter
// registration live in src/providers/registry.mjs. Retained through 0.3.x and
// removed in 0.4.0.
export {
  DEFAULT_PROVIDER_NAME,
  capabilitiesFor,
  createAdapter,
  createAdapterFromDir,
  listProviderNames,
  loadProvider,
  loadProviders,
  prepareTask,
  resolveProvider,
  validateProviderConfig,
} from '../../src/providers/registry.mjs';
