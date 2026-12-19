import {RuntimeSettlement} from '../runtime/settlement.mjs';
import {runtimeSnapshot} from '../runtime/snapshot.mjs';
import {TaskLifecycle, transition} from './lifecycle.mjs';
import {conflictError, notFoundError} from '../operations/errors.mjs';

/**
 * Own task lifecycle transactions that span more than one side effect. The
 * repository persists records; this module owns validation order, the optional
 * `stopping` state, and rollback after a failed create or stop.
 *
 * Hooks are deliberately narrow:
 *   runtime.facts/has/beginClose/sendClose/waitForExit/forget/closeError/markUntrusted/forceExit
 *   commit(task, events) -> saved task
 *   workspace.materialize/rollback
 *   acceptance.writeReportAndCommit(task, {commit, events}), acceptance.revoke(task)
 */
export class TaskTransaction {
  constructor({
    runtime,
    repository,
    commit,
    workspace = {},
    acceptance = {},
    now = () => new Date().toISOString(),
    gracefulExitTimeoutMs,
    forceExitTimeoutMs,
    settlement = null,
  } = {}) {
    if (!runtime) throw new Error('runtime dependency is required');
    if (!repository) throw new Error('repository dependency is required');
    if (typeof commit !== 'function') throw new Error('commit dependency is required');
    this.runtime = runtime;
    this.repository = repository;
    this.commit = commit;
    this.workspace = workspace;
    this.acceptance = acceptance;
    this.now = now;
    this.gracefulExitTimeoutMs = gracefulExitTimeoutMs;
    this.forceExitTimeoutMs = forceExitTimeoutMs;
    this.settlement = settlement ?? new RuntimeSettlement({now});
  }

  /**
   * Execute the create transaction. The caller supplies a fully validated
   * request and a record builder; directory creation and record persistence
   * are rolled back together if either workspace materialization or the first
   * save fails.
   */
  create({
    taskId,
    request,
    directory,
    makeDirectories,
    removeDirectory,
    preflight,
    buildRecord,
  }) {
    makeDirectories();
    let lease = null;
    let task = null;
    try {
      lease = typeof this.workspace.acquire === 'function'
        ? this.workspace.acquire({
          workspace: preflight.workspace,
          mode: preflight.workspaceMode,
          taskId,
          conflictFor: preflight.conflictFor,
        }).lease
        : this.workspace.materialize(preflight.workspacePlan);
      task = buildRecord({request, lease, directory});
      this.commit(task);
      return {task, lease};
    } catch (error) {
      try { this.workspace.rollback?.(lease); } catch {}
      try { removeDirectory(); } catch {}
      try { this.repository.delete(task?.id ?? taskId); } catch {}
      throw error;
    }
  }

  /**
   * Cancel or close one task. The final action is validated before runtime is
   * touched. A runtime-backed task enters `stopping`, sends close, waits for
   * confirmed exit, and then merges the final lifecycle fields into the latest
   * record so a terminal round cannot be overwritten by a stale snapshot.
   */
  async stop(taskId, {closed = false, reason} = {}) {
    const existing = this.repository.get(taskId);
    if (existing.status === 'closed') return {task: existing, unchanged: true};
    const action = closed ? 'close' : 'stop';
    TaskLifecycle.assertStop(existing, action);
    const snapshot = typeof this.runtime.snapshot === 'function'
      ? this.runtime.snapshot(taskId, existing)
      : runtimeSnapshot(existing.runtime);
    if (snapshot?.manualActionRequired) {
      throw conflictError(`Task ${taskId} has an unverified residual runtime; confirm PID ${snapshot.pid} manually before closing`);
    }

    const facts = this.runtime.facts(taskId);
    if (!facts && ['running', 'stopping'].includes(existing.status)) {
      throw conflictError(`Task ${taskId} has no owned runtime handle; exit is unconfirmed, refusing to change state`);
    }

    if (facts) {
      if (!this.runtime.beginClose(taskId)) throw conflictError('Already stopping; refresh state');
      const stopping = existing.status === 'stopping'
        ? existing
        : transition(existing, 'begin_stop');
      this.commit(stopping, [{kind: 'stop_requested', closed}]);
      // A retained handle whose process already exited has nobody to ask;
      // skip the close message and go straight to the exit projection.
      if (!this.runtime.hasExited?.(taskId) && this.runtime.sendClose(taskId)) {
        this.runtime.markUntrusted(taskId, 'close IPC send failure');
      }

      const graceful = await this.runtime.waitForExit(taskId, this.gracefulExitTimeoutMs);
      if (!graceful) {
        await this.runtime.forceExit(taskId);
        const gone = await this.runtime.waitForExit(taskId, this.forceExitTimeoutMs);
        if (!gone) {
          this.runtime.abortClose?.(taskId);
          const outcome = this.settlement.close({
            task: this.repository.peek(taskId) ?? stopping,
            exitConfirmed: false,
          });
          throw conflictError(outcome.error
            ?? `Task ${taskId}: could not confirm worker exit; data and workspace lock retained`);
        }
      }

      const closeError = this.runtime.closeError(taskId);
      const outcome = this.settlement.close({
        task: this.repository.peek(taskId) ?? stopping,
        exitConfirmed: true,
        closeError,
      });
      if (outcome.releaseHandle === false) {
        this.runtime.abortClose?.(taskId);
        throw conflictError(outcome.error);
      }

      if (closeError) {
        // The handle may be forgotten only after the failed terminal record is
        // durable; otherwise a retry would find `stopping` with no handle.
        try {
          this.commit(outcome.task);
        } catch (error) {
          this.runtime.abortClose?.(taskId);
          throw error;
        }
        this.runtime.forget(taskId);
        throw conflictError(outcome.error);
      }

      const latest = this.repository.peek(taskId) ?? outcome.task;
      const transitioned = transition(latest, action);
      const finalTask = {...transitioned, error: reason ?? transitioned.error};
      const finalEvent = {kind: closed ? 'closed' : 'cancelled'};
      let savedTask = finalTask;
      try {
        savedTask = this.commitFinal(finalTask, closed, [finalEvent]);
      } catch (error) {
        this.runtime.abortClose?.(taskId);
        throw error;
      }
      const forgotten = this.runtime.forget(taskId);
      if (!forgotten && this.runtime.has(taskId)) {
        throw conflictError(`Task ${taskId}: worker exit was confirmed but the runtime handle could not be released`);
      }
      return {task: savedTask, unchanged: false};
    }

    const latest = this.repository.peek(taskId) ?? existing;
    const transitioned = transition(latest, action);
    const finalTask = {...transitioned, error: reason ?? transitioned.error};
    const finalEvent = {kind: closed ? 'closed' : 'cancelled'};
    return {task: this.commitFinal(finalTask, closed, [finalEvent]), unchanged: false};
  }

  /**
   * Persist the terminal record and its event through one commit. A close
   * writes the report and the record that carries its hash as one sequence:
   * the report is rolled back if the commit fails, so a reader can never see a
   * new report pointing at an old task or an event without its record.
   */
  commitFinal(task, closed, events = []) {
    if (!closed) return this.commit(task, events) ?? task;
    if (typeof this.acceptance?.writeReportAndCommit !== 'function') {
      throw new Error('acceptance.writeReportAndCommit is required to close a task');
    }
    return this.acceptance.writeReportAndCommit(task, {
      commit: this.commit,
      events,
    }).task ?? task;
  }

  /**
   * Apply a rework/run transition and the acceptance revocation in one
   * mutation. The caller has already run its policy checks; this method keeps
   * the ordering and source immutability in one place.
   */
  beginRun(task, configure) {
    const next = transition(task, 'run');
    if (typeof this.acceptance.revoke === 'function') {
      const revoked = this.acceptance.revoke(next);
      next.acceptance = revoked.acceptance;
      next.reportHash = revoked.reportHash;
    }
    if (typeof configure === 'function') configure(next);
    return next;
  }

  /**
   * Prepare the next round after the previous runtime has explicitly released.
   * The caller supplies a fully-validated prompt/budget/effort and a policy
   * snapshot; this method owns read-after-gate, lifecycle transition,
   * acceptance revocation, round numbering, and the persisted round record.
   */
  async prepareRun(taskId, {
    prompt,
    maxTokens,
    effort = null,
    policy = {meta: {}, text: null},
    configure,
    events = [],
  } = {}) {
    const startedAt = this.now();
    let current = this.repository.peek(taskId);
    if (!current) throw notFoundError('Unknown task');
    const active = this.runtime.facts(taskId);
    if (active && active.phase !== 'idle') {
      const released = await this.runtime.waitForRelease(taskId);
      current = this.repository.peek(taskId) ?? current;
      if (!released) {
        throw conflictError(`Task ${taskId}: previous runtime exited before releasing its round; create a new task`);
      }
      if (current.status === 'running') {
        throw conflictError('Task is already running; wait for the current round to finish');
      }
    }
    if (current.status === 'running') {
      throw conflictError('Task is already running; wait for the current round to finish');
    }
    const roundId = this.runtime.createRoundId();
    const next = this.beginRun(current, value => {
      value.error = null;
      value.output = null;
      value.maxTokens = maxTokens;
      value.effort = effort;
      value.runtimeHealth = 'starting';
      if (typeof configure === 'function') configure(value);
    });
    if (policy?.meta?.applied) {
      next.policySnapshot = {
        version: policy.meta.version,
        sha256: policy.meta.sha256,
        text: policy.text,
      };
    }
    const number = next.rounds.length + 1;
    next.rounds = [...next.rounds, {
      roundId,
      number,
      prompt,
      startedAt,
      maxTokens,
      effort,
      policy: policy?.meta ?? {},
    }];
    const roundStarted = {kind: 'round_started', roundId, number, maxTokens, effort};
    // Extra events (a rework override, a respawn) share the round-start
    // commit, so a failed gate can never leave an event without the record.
    this.commit(next, [...events, roundStarted]);
    return {task: next, roundId, number, startedAt};
  }
}
