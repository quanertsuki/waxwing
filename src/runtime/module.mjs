// The Runtime module owns one task's single-round lifecycle. Everything that a
// round can race on lives behind this interface:
//
//   * the unique roundId allocated for every dispatch
//   * the run -> ack -> events/heartbeat -> result|error -> released ordering
//   * rejection of a busy worker and the discard of late/duplicate messages
//   * the ACK, heartbeat, and round timers
//   * the terminal and release gates, so a result is never a release
//   * process-exit confirmation plus the identity state recovery needs
//   * the Provider-fallback handoff, which only fires after `released`
//
// Callers supply a small `hooks` object for the effects the manager still owns
// (task records, lifecycle transitions, workspace-facing events, process
// forking). No filesystem, Git, acceptance, usage, or Provider discovery code
// belongs here.
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import {atomicJson as writeAtomicJson} from '../storage/durable-file.mjs';
import {
  DEFAULT_ACK_TIMEOUT_MS,
  HEARTBEAT_STALE_MS,
  ROUND_MESSAGE_KINDS,
  closeMessage,
  createRoundId,
  isRoundId,
  runMessage,
  validateMessage,
} from './protocol.mjs';
import {runtimeSnapshot} from './snapshot.mjs';
import {RuntimeSettlement} from './settlement.mjs';
import {conflictError} from '../operations/errors.mjs';

/**
 * Resolve the configured round timers into one value object. The Runtime module,
 * not the manager, owns the defaults, so a missing or nonsense config value can
 * never disable an ACK, heartbeat, or round deadline silently.
 */
export function roundTimeouts(source = {}) {
  const ackSeconds = Number(source.ackTimeoutSeconds);
  const staleMs = Number(source.heartbeatStaleMs);
  const checkMs = Number(source.heartbeatCheckMs);
  const roundSeconds = Number(source.roundTimeoutSeconds);
  return {
    ackTimeoutMs: Number.isFinite(ackSeconds) && ackSeconds > 0
      ? ackSeconds * 1000
      : DEFAULT_ACK_TIMEOUT_MS,
    heartbeatStaleMs: staleMs > 0 ? staleMs : HEARTBEAT_STALE_MS,
    heartbeatCheckMs: checkMs > 0 ? checkMs : DEFAULT_HEARTBEAT_CHECK_MS,
    roundTimeoutMs: Number.isFinite(roundSeconds) && roundSeconds > 0 ? roundSeconds * 1000 : 0,
  };
}

const ACTIVE_EVENT_PHASES = new Set(['running', 'awaiting_ack']);
const RECOVERABLE_STATUSES = new Set(['running', 'stopping']);
const DEFAULT_HEARTBEAT_CHECK_MS = 5_000;
const DEFAULT_EXIT_TIMEOUT_MS = 14_000;
const FORCE_EXIT_TIMEOUT_MS = 5_000;

// Release and exit gates. A terminal message is not permission to dispatch the
// next round: only an explicit `released` opens the gate, and only the process
// handle can confirm an exit. Only `Runtime` uses these.

/** Release every waiter on the gate with one verdict. */
function settleRecordRelease(record, value) {
  if (!record?.releaseWaiters) return;
  const waiters = record.releaseWaiters.splice(0);
  for (const resolve of waiters) resolve(value);
}

/** Resolve once the active round releases; an exited record yields false. */
function waitForRecordRelease(record) {
  if (!record || record.phase === 'idle') return Promise.resolve(true);
  if (record.phase === 'exited') return Promise.resolve(false);
  return new Promise(resolve => record.releaseWaiters.push(resolve));
}

/** True only when the process handle reports an exit code or signal. */
function recordHasExited(record) {
  const value = record?.w;
  return value?.exitCode !== null && value?.exitCode !== undefined
    || value?.signalCode !== null && value?.signalCode !== undefined;
}

/** Wait for the owned process exit event, including an already-exited handle. */
function waitForRecordExit(record, timeoutMs) {
  return new Promise(resolve => {
    if (recordHasExited(record)) {
      resolve(true);
      return;
    }
    let settled = false;
    const finish = value => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      record.w.off?.('exit', onExit);
      resolve(value);
    };
    const onExit = () => finish(true);
    const timer = setTimeout(() => finish(false), timeoutMs);
    record.w.once?.('exit', onExit) ?? record.w.on?.('exit', onExit);
  });
}

/**
 * Hooks the manager (or a test double) implements:
 *   spawn({task, ownerMarker}) -> process handle        (required on first round)
 *   latest(id) -> task record | null                    (required)
 *   commit({task, payload})                             (required; one write)
 *   transition({task, action}) -> task                   (required for terminal/exit)
 *   log({task, rec, chunk})                              (optional)
 *   untrusted({id, detail})                              (optional observer)
 *   kill(handle)                                         (required for forceExit)
 *   terminal({task, rec, message})                       (result|error policy)
 *   terminalMissing({task, rec, message})                (released without terminal)
 *   workerBusy({task, rec, message})
 *   released({task, rec, fallback})                      (next-round handoff)
 *   ackTimeout({task, rec, roundId, timeoutMs})
 *   roundTimeout({rec, roundId, timeoutMs})
 *
 * The Runtime also owns runtime.json: `recordFile(id)` names the file and
 * `atomicJson`/`files` are injectable I/O. Callers only receive deeply frozen
 * snapshots through `facts`, `snapshot`, and `readPersisted`.
 */
export class Runtime {
  #records;
  #closeErrors;
  #persisted;

  constructor(hooks = {}, options = {}) {
    if (typeof hooks.commit !== 'function') throw new Error('commit hook is required');
    this.hooks = hooks;
    // Process failures are projected through the same settlement rules the
    // manager uses for every other runtime fact.
    this.settlement = options.settlement ?? new RuntimeSettlement();
    this.now = options.now ?? (() => new Date().toISOString());
    this.recordFile = options.recordFile ?? null;
    this.atomicJson = options.atomicJson ?? writeAtomicJson;
    this.files = options.files ?? fs;
    this.verifyIdentity = options.verifyIdentity ?? null;
    this.#records = new Map();
    this.#persisted = new Map();
    // A worker can report a close error and exit immediately; keep that fact
    // until the close transaction has persisted its outcome.
    this.#closeErrors = new Map();
  }

  // --- identity state --------------------------------------------------------
  /**
   * True while an owned handle is retained, including one whose process has
   * already exited. The handle outlives the exit so a failed final save can be
   * retried; only `forget` removes it.
   */
  has(id) { return this.#records.has(id); }
  /**
   * Read-only snapshot of the retained runtime, or null when no handle is held.
   * The mutable record, process handle, and timers stay inside this module.
   */
  facts(id) {
    const rec = this.#records.get(id);
    if (!rec) return null;
    return Object.freeze({
      held: true,
      live: rec.phase !== 'exited',
      phase: rec.phase,
      closing: Boolean(rec.closing),
      exitConfirmed: rec.phase === 'exited',
      unreworkableReason: rec.unreworkableReason ?? null,
      pid: rec.w?.pid ?? null,
      roundId: rec.roundId,
      health: rec.health,
    });
  }

  /**
   * Read-only view of one task's runtime: the retained handle when present,
   * otherwise runtime.json, and finally a legacy task.runtime copy. Every
   * result is deeply frozen and consumers never mutate runtime state.
   */
  snapshot(id, task = null) {
    const rec = this.#records.get(id);
    if (rec) {
      const persisted = this.#persisted.get(id) ?? {};
      return runtimeSnapshot({
        ...persisted,
        taskId: rec.id,
        pid: rec.w?.pid ?? null,
        ownerMarker: rec.ownerMarker,
        startedAt: rec.startedAt,
        roundId: rec.roundId,
        phase: rec.phase,
        health: rec.health,
        lastHeartbeatAt: rec.lastHeartbeatAt
          ? new Date(rec.lastHeartbeatAt).toISOString()
          : null,
        unreworkableReason: rec.unreworkableReason ?? null,
      });
    }
    return this.readPersisted(id, task?.runtime ?? null);
  }

  /** The persisted runtime record, or null when no readable record exists. */
  readPersisted(id, legacy = null) {
    if (this.#persisted.has(id)) return this.#persisted.get(id);
    if (this.recordFile) {
      try {
        const parsed = JSON.parse(this.files.readFileSync(this.recordFile(id), 'utf8'));
        const snapshot = runtimeSnapshot(parsed);
        if (snapshot) {
          this.#persisted.set(id, snapshot);
          return snapshot;
        }
      } catch {
        // A missing or damaged runtime file falls back to the legacy record.
      }
    }
    return runtimeSnapshot(legacy);
  }

  /** Persist a recovery projection; runtime.json writes stay inside Runtime. */
  persistRecovered(record) {
    if (!record || typeof record !== 'object' || typeof record.taskId !== 'string') {
      throw new Error('runtime record is required');
    }
    const snapshot = runtimeSnapshot(record);
    if (this.recordFile) this.atomicJson(this.recordFile(record.taskId), snapshot);
    this.#persisted.set(record.taskId, snapshot);
    return snapshot;
  }

  /**
   * Apply restart recovery to one restored task: load runtime.json (or a
   * legacy task.runtime record), verify the recorded process, project the
   * settlement outcome, and persist the recovered runtime before returning the
   * next task record.
   */
  recover(task, {verifyIdentity = this.verifyIdentity} = {}) {
    if (!task || typeof task !== 'object') throw new Error('task record is required');
    if (!RECOVERABLE_STATUSES.has(task.status)) return task;
    const record = this.readPersisted(task.id, task.runtime ?? null);
    if (!record) {
      const base = {...task};
      delete base.runtime;
      return {
        ...base,
        status: 'failed',
        error: 'Manager restarted; the old runtime is no longer reusable, so inspect the workspace and create a new task for follow-up work',
      };
    }
    if (typeof verifyIdentity !== 'function') {
      throw new Error('verifyIdentity dependency is required for runtime recovery');
    }
    const outcome = this.settlement.recover({
      task,
      runtime: record,
      identity: verifyIdentity(record),
    });
    if (outcome.decision === 'not-recoverable') return outcome.task;
    try {
      this.persistRecovered(outcome.runtime);
    } catch {
      // The task projection is still committed; a failed runtime write must
      // not prevent the rest of the manager from loading.
    }
    return outcome.task;
  }
  /** Every retained handle, exited-but-unforgotten ones included. */
  ids() { return [...this.#records.keys()]; }
  /**
   * True only while the owned process has not been observed to exit. Callers
   * that mean "a Worker is (or may be) writing" use this instead of `has`.
   */
  isLive(id) {
    const rec = this.#records.get(id);
    return Boolean(rec) && rec.phase !== 'exited';
  }
  /** Ids of processes that have not been observed to exit. */
  liveIds() { return [...this.#records.values()].filter(rec => rec.phase !== 'exited').map(rec => rec.id); }
  /** Drop an owned handle once its exit is demonstrably confirmed. */
  forget(id) {
    const rec = this.#records.get(id);
    if (rec && recordHasExited(rec)) {
      this.#records.delete(id);
      this.#closeErrors.delete(id);
      return true;
    }
    if (!rec) {
      this.#closeErrors.delete(id);
      return false;
    }
    return false;
  }
  unreworkableReason(id) { return this.#records.get(id)?.unreworkableReason ?? null; }
  /**
   * Mark a retained runtime untrusted and persist the verdict immediately, so
   * a restart cannot lose it with the handle. The first reason wins.
   */
  markUntrusted(id, detail) {
    const rec = this.#records.get(id);
    if (!rec || rec.unreworkableReason) return false;
    rec.unreworkableReason = `Runtime ${detail}; the old session state is untrusted and cannot be reworked; create a new task for follow-up work`;
    const task = this.hooks.latest?.(id);
    if (task) {
      try { this.persist(task, rec); } catch {}
    }
    return true;
  }

  createRoundId() { return createRoundId(); }

  deferFallback(id, payload) {
    const rec = this.#records.get(id);
    if (rec) rec.pendingFallback = payload;
    return rec;
  }

  // --- gates -----------------------------------------------------------------
  /** Resolve only once the active round has released, never on a bare result. */
  waitForRelease(value) {
    return waitForRecordRelease(this.#rec(value));
  }

  waitForExit(value, timeoutMs = DEFAULT_EXIT_TIMEOUT_MS) {
    const rec = this.#rec(value);
    if (!rec) return Promise.resolve(true);
    return waitForRecordExit(rec, timeoutMs);
  }

  hasExited(value) { return recordHasExited(this.#rec(value)); }
  /** Force-exit the owned process through the handle this module retained. */
  async forceExit(id) {
    const rec = this.#records.get(id);
    if (!rec) throw new Error(`Task ${id} has no owned runtime handle to force-exit`);
    if (typeof this.hooks.kill !== 'function') {
      throw new Error('kill hook is required to force runtime exit');
    }
    await this.hooks.kill(rec.w);
  }

  isClosing(id) { return Boolean(this.#records.get(id)?.closing); }

  /** Mark a close in flight and stop watching the round. False when already closing. */
  beginClose(id) {
    const rec = this.#records.get(id);
    if (!rec || rec.closing) return false;
    rec.closing = true;
    this.clearMonitors(rec);
    return true;
  }

  /**
   * Undo a close attempt that failed before the terminal record was durable,
   * so the caller can retry instead of being stuck behind `Already stopping`.
   */
  abortClose(id) {
    const rec = this.#records.get(id);
    if (!rec || !rec.closing) return false;
    rec.closing = false;
    return true;
  }

  /** Ask the owned process to close. Returns the error when the request cannot be sent. */
  sendClose(id) {
    const rec = this.#records.get(id);
    if (!rec) return null;
    try {
      if (rec.w.connected) rec.w.send(closeMessage());
      return null;
    } catch (error) {
      const detail = `close request failed: ${error.message}`;
      rec.closeError = rec.closeError ?? detail;
      this.#closeErrors.set(id, rec.closeError);
      return error;
    }
  }

  /** Survives process exit so a late or final close error is never lost. */
  closeError(id) {
    return this.#closeErrors.get(id) ?? this.#records.get(id)?.closeError ?? null;
  }

  // --- round lifecycle -------------------------------------------------------
  /** Health is runtime state, so it is persisted and evented through the same hooks. */
  reportHealth(task, rec, health, detail = null) {
    if (!rec || rec.health === health) return;
    rec.health = health;
    const next = {...task, runtimeHealth: health};
    try {
      this.persist(next, rec, detail ? {healthDetail: detail} : {});
    } catch {}
    this.#commit(next, {kind: 'runtime_health', health, detail});
  }

  /**
   * Dispatch one round: allocate or accept the roundId, attach the process
   * listeners on first use, arm every timer, then send the run message. A
   * synchronous send failure clears the monitors, marks the runtime untrusted,
   * and rethrows so the caller can record a traceable startup failure.
   * @returns {{roundId: string}}
   */
  openRound(task, options = {}) {
    const roundId = options.roundId ?? this.createRoundId();
    if (!isRoundId(roundId)) throw new Error('A valid roundId is required');
    // A respawning round replaces an exited handle before anything is sent:
    // reusing it would address the dead Worker instead of a fresh one.
    if (options.respawn === true) this.prepareRespawn(task.id);
    let rec = this.#records.get(task.id);
    if (!rec) {
      const ownerMarker = randomUUID();
      const handle = this.hooks.spawn({task, ownerMarker});
      rec = this.adopt(task, handle, ownerMarker);
    }
    const timeouts = {
      ackTimeoutMs: DEFAULT_ACK_TIMEOUT_MS,
      heartbeatStaleMs: HEARTBEAT_STALE_MS,
      heartbeatCheckMs: DEFAULT_HEARTBEAT_CHECK_MS,
      roundTimeoutMs: null,
      ...options.timeouts,
    };
    rec.roundId = roundId;
    rec.phase = 'awaiting_ack';
    rec.health = 'starting';
    rec.lastHeartbeatAt = Date.now();
    rec.terminalMessage = null;
    rec.rejectedRound = false;
    rec.pendingFallback = null;
    this.persist(task, rec);
    this.armAckTimer(rec, roundId, timeouts.ackTimeoutMs);
    this.armHeartbeatWatch(rec, roundId, timeouts.heartbeatStaleMs, timeouts.heartbeatCheckMs);
    if (Number(timeouts.roundTimeoutMs) > 0) this.armRoundTimer(rec, roundId, timeouts.roundTimeoutMs);
    const message = runMessage({
      roundId,
      task,
      round: options.round,
      ownerMarker: rec.ownerMarker,
    });
    try {
      rec.w.send(message);
    } catch (error) {
      this.clearMonitors(rec);
      this.markUntrusted(task.id, 'IPC send failure');
      this.hooks.untrusted?.({id: task.id, detail: 'IPC send failure'});
      throw error;
    }
    return {roundId};
  }

  /**
   * Drop the retained handle of an exited runtime so a file-backed task can
   * start a new round in a fresh Worker. A live or unconfirmed handle is a
   * conflict: respawning must never release a workspace lock that is still held.
   */
  prepareRespawn(id) {
    const retained = this.#records.get(id);
    if (!retained) return false;
    if (retained.phase !== 'exited' || !recordHasExited(retained)) {
      throw conflictError(`Task ${id} cannot respawn while its retained runtime is live or its exit is unconfirmed`);
    }
    return this.forget(id);
  }

  /** Register a freshly spawned handle and start listening for its messages. */
  adopt(task, handle, ownerMarker) {
    const rec = {
      id: task.id,
      w: handle,
      ownerMarker,
      startedAt: new Date().toISOString(),
      timer: null,
      ackTimer: null,
      heartbeatWatch: null,
      closing: false,
      closeError: null,
      unreworkableReason: null,
      logBytes: 0,
      roundId: null,
      phase: 'idle',
      health: 'starting',
      lastHeartbeatAt: null,
      terminalMessage: null,
      pendingFallback: null,
      releaseWaiters: [],
      rejectedRound: false,
      identityVerified: false,
    };
    this.#records.set(task.id, rec);
    this.#closeErrors.delete(task.id);
    const next = {...task, runtimeHealth: rec.health};
    try {
      this.persist(next, rec);
    } catch {}
    this.#commit(next);
    for (const stream of [handle.stdout, handle.stderr]) {
      stream?.on?.('data', chunk => this.hooks.log?.({
        task: this.hooks.latest?.(task.id) ?? task,
        rec,
        chunk,
      }));
    }
    handle.on?.('message', message => this.onMessage(task.id, message));
    handle.on?.('error', error => this.onProcessError(task.id, error));
    handle.on?.('exit', code => this.onProcessExit(task.id, code));
    return rec;
  }

  /** Route one worker message. Late, duplicate, and out-of-order work is discarded. */
  onMessage(taskId, msg) {
    const task = this.hooks.latest?.(taskId);
    if (!task || !msg) return;
    const rec = this.#records.get(taskId);
    if (!rec) return;

    const checked = validateMessage(msg);
    if (!checked.ok) {
      this.noteIgnored(task, rec, msg, checked.reason);
      return;
    }
    if (msg.kind === 'closed') {
      // The Worker finished its own close; process exit remains the gate.
      rec.workerClosed = true;
      return;
    }

    if (msg.kind === 'ready') {
      if (msg.ownerMarker && msg.ownerMarker !== rec.ownerMarker) {
        rec.unreworkableReason = 'Runtime identity marker did not match; create a new task';
        this.reportHealth(task, rec, 'unhealthy', 'owner marker mismatch');
        return;
      }
      const identityVerified = Boolean(msg.ownerMarker === rec.ownerMarker);
      // The Worker re-sends `ready` on every openai-chat round. An unchanged
      // state is not a write.
      if (task.runtimeReady === true && rec.identityVerified === identityVerified) return;
      rec.identityVerified = identityVerified;
      const next = {...task, runtimeReady: true};
      try {
        this.persist(next, rec, {
          workerPid: msg.pid ?? rec.w.pid ?? null,
          workerStartedAt: msg.startedAt ?? null,
          identityVerified,
        });
      } catch {}
      this.#commit(next);
      return;
    }

    if (msg.kind === 'worker_busy') {
      if (msg.roundId === rec.roundId) {
        rec.rejectedRound = true;
        rec.unreworkableReason = 'Worker rejected a run because its previous round was not released';
        this.clearAckTimer(rec);
        this.hooks.workerBusy?.({task, rec, message: msg});
      }
      return;
    }

    if (msg.kind === 'protocol_error') {
      rec.unreworkableReason = `Worker protocol error: ${msg.error}`;
      this.reportHealth(task, rec, 'unhealthy', msg.error);
      return;
    }

    if (ROUND_MESSAGE_KINDS.has(msg.kind)) {
      if (!isRoundId(msg.roundId) || msg.roundId !== rec.roundId) {
        this.noteIgnored(task, rec, msg, 'roundId does not match the active round');
        return;
      }
    }

    if (msg.kind === 'ack') {
      if (rec.phase !== 'awaiting_ack' || rec.rejectedRound) {
        this.noteIgnored(task, rec, msg, 'ack arrived outside awaiting_ack');
        return;
      }
      this.clearAckTimer(rec);
      rec.phase = 'running';
      rec.lastHeartbeatAt = Date.now();
      this.reportHealth(task, rec, 'healthy');
      this.#commit(task, {kind: 'round_ack', roundId: msg.roundId});
      return;
    }

    if (msg.kind === 'heartbeat') {
      if (rec.phase !== 'running') return;
      rec.lastHeartbeatAt = Date.now();
      if (rec.health !== 'healthy') this.reportHealth(task, rec, 'healthy');
      return;
    }

    if (msg.kind === 'event') {
      if (task.status !== 'running' || !ACTIVE_EVENT_PHASES.has(rec.phase)) {
        this.noteIgnored(task, rec, msg, 'task is not accepting round events');
        return;
      }
      const notification = msg.notification;
      const next = {
        ...task,
        lastEvent: notification.params?.event?.type ?? notification.method,
        eventCount: (task.eventCount ?? 0) + 1,
      };
      this.#commit(next, msg);
      return;
    }

    if (msg.kind === 'close_error') {
      rec.closeError = msg.error;
      this.#closeErrors.set(taskId, msg.error);
    }

    if (msg.kind === 'result' || msg.kind === 'error') {
      if (rec.terminalMessage) {
        this.noteIgnored(task, rec, msg, 'duplicate terminal message');
        return;
      }
      if (task.status !== 'running') {
        this.noteIgnored(task, rec, msg, 'task is not accepting a terminal message');
        return;
      }
      if (rec.phase !== 'running') {
        this.noteIgnored(task, rec, msg, 'terminal message arrived before ack');
        return;
      }
      this.clearAckTimer(rec);
      if (rec.timer) clearTimeout(rec.timer);
      rec.timer = null;
      rec.phase = 'finished';
      rec.terminalMessage = msg;
      this.hooks.terminal?.({task, rec, message: msg});
      return;
    }

    if (msg.kind === 'released') {
      if (rec.phase === 'idle' || rec.phase === 'exited') {
        this.noteIgnored(task, rec, msg, 'release arrived while runtime was idle');
        return;
      }
      if (!rec.terminalMessage) {
        rec.unreworkableReason = 'Worker released a round without a terminal message';
        this.hooks.terminalMissing?.({task, rec, message: msg});
      }
      // The protocol-error transition may have replaced the record. Re-read
      // before persisting release metadata so an older object cannot overwrite
      // the failure or reuse an earlier event sequence.
      const released = this.hooks.latest?.(taskId) ?? task;
      this.clearMonitors(rec);
      rec.phase = 'idle';
      rec.roundId = null;
      rec.terminalMessage = null;
      rec.rejectedRound = false;
      rec.lastHeartbeatAt = null;
      rec.health = 'idle';
      const next = {...released, runtimeHealth: 'idle'};
      try {
        this.persist(next, rec);
      } catch {}
      this.#commit(next, {kind: 'round_released', roundId: msg.roundId});
      // Releasing the gate is what lets a queued rework or Provider fallback
      // dispatch; nothing may start a new round before this point.
      settleRecordRelease(rec, true);
      const fallback = rec.pendingFallback;
      rec.pendingFallback = null;
      this.hooks.released?.({task: next, rec, fallback});
      return;
    }
  }

  onProcessError(taskId, error) {
    const rec = this.#records.get(taskId);
    if (!rec) return;
    this.markUntrusted(taskId, 'process error');
    this.hooks.untrusted?.({id: taskId, detail: 'process error'});
    this.clearMonitors(rec);
    rec.phase = 'exited';
    settleRecordRelease(rec, false);
    const task = this.hooks.latest?.(taskId);
    if (!task) return;
    try { this.persist(task, rec, {exitReason: `Task ${taskId} worker error: ${error.message}`}); } catch {}
    const outcome = this.settlement.processError({task, error});
    this.#settle(outcome);
  }

  onProcessExit(taskId, code) {
    const rec = this.#records.get(taskId);
    if (!rec) return;
    this.clearMonitors(rec);
    rec.phase = 'exited';
    // A runtime that exited before releasing its round may never resume, so
    // whoever waits at the gate gets false rather than a silent stall.
    settleRecordRelease(rec, false);
    // The handle stays until `forget`: a terminal record that failed to save
    // must still find a retryable `stopping` task. `isLive` reports the exit.
    const task = this.hooks.latest?.(taskId);
    try { if (task) this.persist(task, rec, {exitCode: code}); } catch {}
    if (!task) return;
    const outcome = this.settlement.processExited({task, code});
    this.#settle(outcome);
  }

  // --- internals -------------------------------------------------------------
  #rec(value) {
    if (typeof value === 'string') return this.#records.get(value) ?? null;
    return value ?? null;
  }

  /** Execute the journal and persistence order for a settlement result. */
  #settle(outcome) {
    if (outcome?.event) this.#commit(outcome.task, outcome.event);
  }

  /**
   * One write for the task record and its event through the manager's commit
   * hook. Settlement callbacks may run inside worker event handlers, so a
   * persistence failure is observed through the manager's own state.
   */
  #commit(task, payload = null) {
    try {
      this.hooks.commit({task, payload});
    } catch {}
  }

  persist(task, rec, extra = {}) {
    const record = {
      taskId: rec.id,
      pid: rec.w?.pid ?? null,
      ownerMarker: rec.ownerMarker,
      startedAt: rec.startedAt,
      roundId: rec.roundId,
      phase: rec.phase,
      health: rec.health,
      lastHeartbeatAt: rec.lastHeartbeatAt ? new Date(rec.lastHeartbeatAt).toISOString() : null,
      // A reason recorded before the exit must outlive the process, so a
      // restart can still refuse to reuse an untrusted old session.
      unreworkableReason: rec.unreworkableReason ?? null,
      updatedAt: this.now(),
      ...extra,
    };
    const snapshot = runtimeSnapshot(record);
    if (this.recordFile) this.atomicJson(this.recordFile(rec.id), snapshot);
    this.#persisted.set(rec.id, snapshot);
    return snapshot;
  }

  noteIgnored(task, rec, msg, reason) {
    this.#commit(task, {
      kind: 'runtime_message_ignored',
      messageKind: msg?.kind ?? null,
      messageRoundId: msg?.roundId ?? null,
      expectedRoundId: rec.roundId,
      reason,
    });
  }

  clearAckTimer(rec) {
    if (rec.ackTimer) clearTimeout(rec.ackTimer);
    rec.ackTimer = null;
  }

  clearMonitors(rec) {
    this.clearAckTimer(rec);
    if (rec.timer) clearTimeout(rec.timer);
    rec.timer = null;
    if (rec.heartbeatWatch) clearInterval(rec.heartbeatWatch);
    rec.heartbeatWatch = null;
  }

  armAckTimer(rec, roundId, timeoutMs) {
    rec.ackTimer = setTimeout(() => {
      if (rec.roundId !== roundId || rec.phase !== 'awaiting_ack') return;
      rec.rejectedRound = true;
      rec.unreworkableReason = `Worker did not acknowledge round ${roundId}; the runtime state is untrusted`;
      this.clearAckTimer(rec);
      const latest = this.hooks.latest?.(rec.id);
      // The process is deliberately retained: an unacknowledged round is
      // untrusted, not dead, and the workspace lock must hold until exit.
      if (latest?.status === 'running') this.hooks.ackTimeout?.({task: latest, rec, roundId, timeoutMs});
    }, timeoutMs);
    rec.ackTimer.unref?.();
  }

  armHeartbeatWatch(rec, roundId, staleMs, checkMs) {
    rec.heartbeatWatch = setInterval(() => {
      if (rec.roundId !== roundId || rec.phase !== 'running' || !rec.lastHeartbeatAt) return;
      if (Date.now() - rec.lastHeartbeatAt < staleMs) return;
      const latest = this.hooks.latest?.(rec.id);
      if (latest) {
        this.reportHealth(latest, rec, 'unhealthy', `heartbeat stale for ${staleMs}ms; process retained`);
      }
    }, checkMs);
    rec.heartbeatWatch.unref?.();
  }

  armRoundTimer(rec, roundId, timeoutMs) {
    rec.timer = setTimeout(() => {
      this.hooks.roundTimeout?.({rec, roundId, timeoutMs});
    }, timeoutMs);
    rec.timer.unref?.();
  }
}

export {DEFAULT_EXIT_TIMEOUT_MS, FORCE_EXIT_TIMEOUT_MS};