import {notFoundError} from '../operations/errors.mjs';

/**
 * Status and closing preconditions for another round. These describe the task
 * lifecycle, not acceptance evidence, so they live beside the rest of the
 * rework decision.
 *
 * When the old Worker is gone, the same statuses accept a rework as when it is
 * live: awaiting_review, failed, and cancelled. A failed task restored after a
 * manager restart therefore qualifies, because the interrupted round never
 * wrote the conversation file; the new round continues from the last completed
 * round. Running and stopping wait for the current process, and closed or
 * accepted tasks always need a new task.
 */
export function reworkStatusRefusal(task, {closing = false} = {}) {
  if (task?.status === 'closed') return 'Task is closed; create a new task for follow-up work';
  if (task?.status === 'accepted') return 'Task is accepted; create a new task for follow-up work';
  if (task?.status === 'running') return 'Task is running; wait for the round to finish or cancel it';
  if (closing) return 'Task is stopping; runtime is closing; wait for exit confirmation';
  if (task?.status === 'stopping') return 'Task is stopping; wait for runtime exit confirmation';
  return null;
}

/**
 * One read-only answer to "may this task start another round, with which
 * limits, and what override must be recorded?". The manager calls `decide`
 * once per rework request and `blockedReason` once per status summary, so the
 * displayed refusal and the action refusal cannot drift. The result carries a
 * record patch; nothing is written until `prepareRun` accepts the round.
 *
 * Continuity without a live Worker. A provider whose round capability declares
 * `sessionContinuity: 'file'` may rework after its Worker exited, because the
 * next Worker reads the task's conversation file. That relaxation needs facts
 * the runtime supplies per decision: whether the old process is proven gone,
 * whether it was marked untrusted before it exited, and whether the task's
 * worktree is still its own. A `'process'` provider (the DSH SDK) keeps the
 * original refusal, and a task whose runtime is still alive is never reworked
 * here.
 */
export class TaskRework {
  constructor({
    usage,
    rounds,
    maxRounds = Infinity,
    isShuttingDown = () => false,
    runtimeFacts = () => ({}),
    workspaceConflict = () => null,
    directory = () => null,
  } = {}) {
    if (!usage) throw new Error('usage dependency is required');
    if (!rounds) throw new Error('rounds dependency is required');
    this.usage = usage;
    this.rounds = rounds;
    this.maxRounds = typeof maxRounds === 'function' ? maxRounds : () => maxRounds;
    this.isShuttingDown = isShuttingDown;
    this.runtimeFacts = runtimeFacts;
    this.workspaceConflict = workspaceConflict;
    this.directory = directory;
  }

  facts(task) {
    return this.runtimeFacts(task) ?? {};
  }

  /**
   * Original refusals are authoritative: an override may bypass only a blocked
   * cumulative limit, never shutdown, lifecycle, runtime, round, or workspace.
   */
  baseRefusal(task, facts = this.facts(task)) {
    if (this.isShuttingDown()) return 'Manager is shutting down; rework is refused';
    const statusRefusal = reworkStatusRefusal(task, {closing: Boolean(facts.closing)});
    if (statusRefusal) return statusRefusal;
    // A retained handle's recorded reason (broken IPC, protocol error, ACK
    // timeout) is more actionable than the generic "runtime is gone".
    if (facts.unreworkableReason) return facts.unreworkableReason;
    const maxRounds = this.maxRounds();
    if (maxRounds !== Infinity && (task.rounds?.length ?? 0) >= maxRounds) {
      return `Maximum ${maxRounds} rounds reached; create a new task for further work`;
    }
    if (!facts.live && (task.rounds?.length ?? 0) > 0) {
      // A file-backed conversation can continue in a freshly spawned Worker;
      // a process-held session cannot. Either way, the old runtime has to be
      // provably gone before this gate passes.
      const sessionContinuity = this.rounds.capabilitiesFor(task.provider).sessionContinuity;
      const refusal = sessionContinuity === 'file'
        ? facts.continuationRefusal
        : `Original runtime is gone; this DSH cannot resume sessionId ${task.sessionId} in a new runtime; create a new task for follow-up work`;
      if (refusal) return refusal;
    }
    const conflict = this.workspaceConflict(task.workspace, task.id);
    if (conflict) {
      return `Workspace overlaps another task (${conflict.id}) with a live runtime; close it before reworking`;
    }
    return null;
  }

  /**
   * Read-only refusal for status views. It does not parse a request or scan
   * metrics again; the caller supplies the snapshot it already computed.
   */
  blockedReason(task, usage = null, {facts} = {}) {
    const base = this.baseRefusal(task, facts ?? this.facts(task));
    if (base) return base;
    if (usage?.limitState === 'blocked') return this.usage.blockedReason(usage);
    return null;
  }

  decide(task, request = {}, {facts} = {}) {
    const validated = this.#validate(task, request);
    const currentFacts = facts ?? this.facts(task);
    const base = this.baseRefusal(task, currentFacts);
    if (base) return {allowed: false, reason: base, task, facts: currentFacts};

    const usageResult = this.usage.decideRework(task, this.directory(task.id), request, {
      inputs: validated.inputs,
      baseBlockedReason: null,
      throwOnRefusal: false,
    });
    if (!usageResult.decision.allowed) {
      return {
        allowed: false,
        reason: usageResult.decision.reason,
        task,
        facts: currentFacts,
        usage: usageResult.usage,
      };
    }

    const maxTokens = this.rounds.resolveBudget({
      requested: validated.requested,
      inherited: task.maxTokens,
    });
    const effort = this.rounds.resolveEffort(task.provider, {
      requested: validated.requestedEffort,
      inherited: task.effort,
    });

    // The usage module returns the next record; extract only the fields this
    // round changes so `prepareRun` can apply them inside its single commit.
    const applied = this.usage.applyRework(task, usageResult);
    const record = {};
    if (usageResult.requestedLimits) record.usageLimits = usageResult.requestedLimits;
    if (usageResult.overrideAt) record.lastLimitOverride = applied.lastLimitOverride;

    // A file-backed provider with no live Worker starts the next round in a new
    // process. Runtime.openRound performs the retained-handle replacement.
    const sessionContinuity = this.rounds.capabilitiesFor(task.provider).sessionContinuity;
    const respawn = !currentFacts.live && (task.rounds?.length ?? 0) > 0 &&
      sessionContinuity === 'file';
    const events = [];
    if (usageResult.event) events.push({...usageResult.event});
    if (respawn) events.push({kind: 'runtime_respawned'});

    return {
      allowed: true,
      reason: null,
      task,
      facts: currentFacts,
      prompt: validated.prompt,
      maxTokens,
      effort,
      record,
      events,
      usage: usageResult.usage,
      respawn,
    };
  }

  /**
   * Read request-local fields after the operation catalogue has validated
   * them. Provider capability checks still run before metrics or writes.
   */
  #validate(task, request) {
    if (!task) throw notFoundError('Unknown task');
    const inputs = this.usage.reworkInputs(task, request);
    const requested = request.maxTokens;
    const requestedEffort = request.effort;
    if (requestedEffort !== undefined) {
      // Rejects an effort the provider does not support before metrics or writes.
      this.rounds.resolveEffort(task.provider, {requested: requestedEffort});
    }
    return {
      inputs,
      requested,
      requestedEffort,
      prompt: request.prompt,
    };
  }
}
