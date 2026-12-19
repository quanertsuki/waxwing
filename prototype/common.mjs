// Deprecated 0.1 compatibility facade. The implementations live in
// src/config/context.mjs, src/paths/path-utils.mjs, src/adapters/client.mjs,
// src/storage/durable-file.mjs, and src/config/data-root.mjs. Retained through
// 0.3.x and removed in 0.4.0.
//
// Nothing here reads configuration at import time: `runtimeContext()` does it
// on first use, and the manager receives its context from the assembly point.
export {atomicJson} from '../src/storage/durable-file.mjs';

export {
  canonicalPath,
  canonicalExistingPath,
  isDriveRoot,
  pathsOverlap,
  sameOrDescendantPath,
} from '../src/paths/path-utils.mjs';
export {
  PROTOTYPE_DIR as HERE,
  PROTOTYPE_DIR,
  createRuntimeContext,
  getConfig,
  runtimeContext,
} from '../src/config/context.mjs';
export {ensureDataDirs, migrateLegacyData} from '../src/config/data-root.mjs';
export {cleanEnvironment, readToken, request} from '../src/adapters/client.mjs';
export {ensureDataDirs as ensureDirs} from '../src/config/data-root.mjs';
