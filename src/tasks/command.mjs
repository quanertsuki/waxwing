/**
 * Own the create command's limit resolution and the immutable inputs that the
 * create transaction consumes. Request fields arrive validated by the
 * operation catalogue; rework eligibility and limits live in `TaskRework`.
 */
export class TaskCommandModule {
  constructor({
    limitsForRequest = (_task, value) => value,
    preflight = null,
    canStart = () => null,
  } = {}) {
    this.limitsForRequest = limitsForRequest;
    this.createPreflight = preflight;
    this.canStart = canStart;
  }

  limits(task, value) {
    return value === undefined ? this.limitsForRequest(task) : this.limitsForRequest(task, value);
  }

  /** Resolve request limits and check shutdown before provider or workspace work. */
  validateCreate(request = {}) {
    const blocked = this.canStart();
    if (blocked) {
      const error = new Error(blocked);
      error.code = 'CREATE_BLOCKED';
      throw error;
    }
    return {
      prompt: request.prompt,
      usageLimits: this.limits(null, request.usageLimits),
      maxTokens: request.maxTokens,
      effort: request.effort,
    };
  }

  /** Validate create in the same order as the compatible manager interface. */
  create(request = {}, {taskId, preflight} = {}) {
    const validated = this.validateCreate(request);
    const {prompt, usageLimits} = validated;
    const resolved = (preflight ?? this.createPreflight)?.({
      request,
      taskId,
      validated,
      prompt,
      usageLimits,
    });
    if (!resolved) {
      const error = new Error('create preflight is required');
      error.code = 'PREFLIGHT_REQUIRED';
      throw error;
    }
    return {
      taskId,
      prompt,
      usageLimits,
      ...resolved,
    };
  }
}
