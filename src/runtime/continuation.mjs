// Continuation evidence for rework: may a task whose Worker is gone start a new
// round, and if not, why? A retained Runtime handle is authoritative; after a
// restart runtime.json plus process-identity verification must prove the old
// process is dead, and an unverifiable PID is not proof.
import {canonicalPath} from '../paths/path-utils.mjs';

function shortMessage(error) {
  const text = error?.message ?? String(error);
  return text.length > 240 ? `${text.slice(0, 239)}…` : text;
}

function pidText(value) {
  return Number.isSafeInteger(value) && value > 0 ? ` (PID ${value})` : '';
}

function pathText(value) {
  return typeof value === 'string' && value ? ` (${value})` : '';
}

export class RuntimeContinuation {
  constructor({runtime, readPersistedRecord, verifyIdentity, verifyWorkspaceLease} = {}) {
    if (!runtime) throw new Error('runtime dependency is required');
    if (typeof readPersistedRecord !== 'function') throw new Error('readPersistedRecord dependency is required');
    if (typeof verifyIdentity !== 'function') throw new Error('verifyIdentity dependency is required');
    if (typeof verifyWorkspaceLease !== 'function') throw new Error('verifyWorkspaceLease dependency is required');
    this.runtime = runtime;
    this.readPersistedRecord = readPersistedRecord;
    this.verifyIdentity = verifyIdentity;
    this.verifyWorkspaceLease = verifyWorkspaceLease;
  }

  /**
   * Facts for one rework decision. The cheap Runtime snapshot is read eagerly;
   * identity and worktree checks run only if the caller reads
   * `continuationRefusal` for a file-continuity task whose Worker is gone.
   */
  facts(task) {
    const handle = this.runtime.facts(task.id);
    let computed = false;
    let refusal = null;
    const evaluate = () => {
      if (computed) return refusal;
      computed = true;
      refusal = handle
        ? this.#retainedRefusal(task, handle)
        : this.#persistedRefusal(task);
      return refusal;
    };
    const facts = {
      closing: Boolean(handle?.closing),
      live: Boolean(handle?.live),
      unreworkableReason: handle?.unreworkableReason ?? null,
    };
    Object.defineProperty(facts, 'continuationRefusal', {enumerable: true, get: evaluate});
    return facts;
  }

  #retainedRefusal(task, handle) {
    return this.#continuationRefusal({
      exitConfirmed: handle.exitConfirmed === true,
      unreworkableReason: handle.unreworkableReason,
      identity: null,
      pid: handle.pid,
      manualActionRequired: false,
      lease: this.verifyWorkspaceLease(task),
    });
  }

  #persistedRefusal(task) {
    const record = this.readPersistedRecord(task.id);
    let identity = null;
    if (record) {
      try { identity = this.verifyIdentity(record); }
      catch (error) { identity = {verified: false, alive: null, reason: shortMessage(error)}; }
    }
    return this.#continuationRefusal({
      exitConfirmed: identity?.alive === false,
      unreworkableReason: record?.unreworkableReason ?? null,
      identity,
      pid: record?.pid ?? null,
      manualActionRequired: record?.manualActionRequired === true ||
        task.workspaceLease?.status === 'locked-unverified',
      lease: this.verifyWorkspaceLease(task),
    });
  }

  /** Order: untrusted verdict, manual residual, alive process, unconfirmed exit, lease. */
  #continuationRefusal(continuation) {
    if (continuation.unreworkableReason) return continuation.unreworkableReason;
    if (continuation.manualActionRequired) {
      return `The old runtime is unverified${pidText(continuation.pid)}; resolve that process manually before reworking this task`;
    }
    const identity = continuation.identity;
    if (identity?.alive === true) {
      const known = Number.isSafeInteger(identity.actual?.pid) ? identity.actual.pid
        : Number.isSafeInteger(continuation.pid) ? continuation.pid : null;
      if (identity.verified === true) {
        return `The original runtime is still running${pidText(known)}; close it before reworking this task`;
      }
      return `Cannot confirm the original runtime exited: ${known ? `PID ${known} is running` : 'the recorded PID is running'} but its identity could not be verified; create a new task or resolve that process manually`;
    }
    if (continuation.exitConfirmed !== true) {
      return 'Cannot confirm the original runtime exited (no verifiable runtime record); create a new task for follow-up work';
    }
    return this.#leaseRefusal(continuation.lease);
  }

  /**
   * An isolated task's worktree has to still be this task's own checkout. A
   * dirty worktree is expected (it holds the task's uncommitted work), but a
   * removed path, a different Git root, or another branch means a new Worker
   * would write somewhere the task no longer owns.
   */
  #leaseRefusal(lease) {
    if (!lease || lease.mode !== 'worktree') return null;
    if (lease.missing || lease.status === 'removed') {
      return `The task's worktree is gone${pathText(lease.expectedRoot)}; create a new task for follow-up work`;
    }
    if (lease.rootError || !lease.root || !lease.branch) {
      return `The task's worktree could not be verified as this task's checkout${pathText(lease.expectedRoot)}; create a new task for follow-up work`;
    }
    if (lease.expectedRoot && canonicalPath(lease.root) !== canonicalPath(lease.expectedRoot)) {
      return `The task's worktree is no longer this task's checkout${pathText(lease.root)}; create a new task for follow-up work`;
    }
    if (lease.expectedBranch && lease.branch !== lease.expectedBranch) {
      return `The task's worktree is on branch ${lease.branch} instead of ${lease.expectedBranch}; create a new task for follow-up work`;
    }
    return null;
  }
}
