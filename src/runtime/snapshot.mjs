import {deepFreeze} from '../storage/record.mjs';

/**
 * Normalize one persisted or legacy runtime record into a deeply frozen,
 * read-only snapshot. Every consumer reads runtime state through this shape,
 * so callers never depend on which fields happened to be stored.
 */
export function runtimeSnapshot(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
  return deepFreeze({
    ...record,
    taskId: record.taskId ?? null,
    pid: Number.isSafeInteger(record.pid) ? record.pid : null,
    ownerMarker: record.ownerMarker ?? null,
    startedAt: record.startedAt ?? null,
    roundId: record.roundId ?? null,
    phase: record.phase ?? null,
    health: record.health ?? 'unknown',
    lastHeartbeatAt: record.lastHeartbeatAt ?? null,
    unreworkableReason: record.unreworkableReason ?? null,
    identityVerified: record.identityVerified ?? null,
    manualActionRequired: record.manualActionRequired === true,
  });
}
