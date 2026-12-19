// Deprecated 0.1 compatibility wrapper. Configuration loading lives in
// src/config/load.mjs. Retained through 0.3.x and removed in 0.4.0.
export {
  PROTOTYPE_DIR,
  loadConfiguration,
  platformDataRoot,
  resolveConfigPath,
  resolveLocalConfigPath,
} from '../src/config/load.mjs';
