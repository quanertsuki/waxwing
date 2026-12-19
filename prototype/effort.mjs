// Deprecated 0.1 compatibility wrapper. Reasoning-effort rules live in
// src/tasks/effort.mjs. Retained through 0.3.x and removed in 0.4.0.
export {
  DEFAULT_EFFORT,
  EFFORTS,
  assertEffort,
  parseOptionalEffort,
  resolveRoundEffort,
} from '../src/tasks/effort.mjs';
