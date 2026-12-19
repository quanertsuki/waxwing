const STATUS_LABELS = {
  created: '已创建',
  running: '运行中',
  stopping: '停止中',
  awaiting_review: '待验收',
  failed: '失败',
  accepted: '已验收',
  closed: '已关闭',
  cancelled: '已取消',
};

const WORKSPACE_LABELS = {
  auto: '自动隔离',
  worktree: '独立 Worktree',
  shared: '共享工作区',
  legacy: '旧版记录',
};

/**
 * Stable read-only task view contract. Adapters may format and lay out these
 * fields, but they must not invent status labels or lifecycle fields.
 */
export function statusLabel(status) {
  return STATUS_LABELS[status] ?? status;
}

export function workspaceLabel(mode) {
  return WORKSPACE_LABELS[mode] ?? mode;
}

export function taskListView(task, {
  summary,
  usage,
  runtimeHealth,
  effort,
  workspaceMode,
  error = task.error ?? null,
}) {
  const item = {
    id: task.id,
    status: task.status,
    statusLabel: statusLabel(task.status),
    roundCount: task.rounds.length,
    live: task.live,
    workspace: task.workspace,
    workspaceMode,
    ...(workspaceMode ? {workspaceLabel: workspaceLabel(workspaceMode)} : {}),
    maxTokens: task.maxTokens,
    accepted: Boolean(task.acceptance),
    cleanupAuthorized: task.cleanupAuthorized,
    provider: task.provider?.name,
    model: task.model,
    error,
    runtimeHealth: runtimeHealth ?? task.runtimeHealth ?? 'unknown',
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    usage,
  };
  if (task.kind === 'research') {
    item.kind = 'research';
    item.batchId = task.batchId ?? null;
    item.shardId = task.shardId ?? null;
  }
  if (summary) {
    item.summary = summary.text;
    if (summary.truncated) item.summaryTruncated = true;
  }
  if (effort) item.effort = effort;
  if (task.rounds.length) item.lastRound = task.rounds.at(-1).number;
  if (summary?.truncated) item.summaryTruncated = true;
  return item;
}

export function taskSummaryView(task, {
  listView,
  usageRounds,
  statusUsage,
  resultPreview,
  resultTotalChars,
  reworkBlockedReason,
  runtimeHealth,
  runtime = null,
  effort,
  workspaceMode,
  sourceWorkspace,
  dataDirectory,
  report,
  error,
}) {
  const last = task.rounds.at(-1);
  return {
    ...listView,
    statusLabel: statusLabel(task.status),
    workspaceMode: workspaceMode ?? listView.workspaceMode ?? null,
    workspaceLabel: workspaceLabel(workspaceMode ?? listView.workspaceMode ?? 'legacy'),
    ...(sourceWorkspace ? {sourceWorkspace} : {}),
    branch: task.workspaceLease?.branch ?? null,
    baseCommit: task.workspaceLease?.baseCommit ?? null,
    worktreeStatus: task.workspaceLease?.status ?? null,
    roundId: last?.roundId ?? null,
    manualActionRequired: Boolean(runtime?.manualActionRequired),
    runtimePhase: runtime?.phase ?? null,
    sessionId: task.sessionId,
    dataDirectory,
    report,
    canRework: reworkBlockedReason === null,
    reworkBlockedReason,
    lastEvent: task.lastEvent ?? null,
    eventCount: task.eventCount ?? 0,
    runtimeReady: Boolean(task.runtimeReady),
    acceptedAt: task.acceptance?.at ?? null,
    resultPreview,
    resultPreviewChars: resultPreview.length,
    resultTotalChars,
    resultPreviewComplete: resultPreview.length >= resultTotalChars,
    resultPreviewTruncated: resultPreview.length < resultTotalChars,
    resultFinishReason: last?.result?.finishReason ?? null,
    lastRound: last ? {
      number: last.number,
      roundId: last.roundId ?? null,
      startedAt: last.startedAt ?? null,
      finishedAt: last.finishedAt ?? null,
      maxTokens: last.maxTokens ?? null,
      ...(last.effort ? {effort: last.effort} : {}),
    } : null,
    usage: statusUsage,
    usageRounds: usageRoundsForSummary(usageRounds),
  };
}

function usageRoundsForSummary(usage) {
  return Array.isArray(usage) ? usage.filter(round => round.requests > 0) : [];
}

export function taskPageView(id, view, page, extra = {}) {
  return {id, view, ...extra, ...page};
}

/**
 * Stable high-level detail contract. The manager supplies the bounded payload
 * and the adapter only adds presentation-neutral, shared fields.
 */
export function taskDetailView(summary, extra = {}) {
  return {...summary, ...extra};
}

/**
 * Fill nullable detail fields so Rust/Vue receive one stable shape.
 * Detail is a control/status response, not a history export, so optional
 * absent fields are omitted rather than filled with dozens of nulls.
 */
export function normalizeTaskDetail(task, summary, runtime = null) {
  // Keep the manager's bounded projection authoritative. Spreading the full
  // task record here would leak rounds, prompts, and results into the default
  // status response, bypassing the paginated history/result views.
  const normalized = {
    ...summary,
    runtimeHealth: summary.runtimeHealth ?? 'unknown',
    cleanupAuthorized: Boolean(summary.cleanupAuthorized),
    manualActionRequired: Boolean(summary.manualActionRequired),
    canRework: Boolean(summary.canRework),
    runtimeReady: Boolean(summary.runtimeReady),
    resultPreviewComplete: Boolean(summary.resultPreviewComplete),
    resultPreviewTruncated: Boolean(summary.resultPreviewTruncated),
    usageRounds: Array.isArray(summary.usageRounds) ? summary.usageRounds : [],
  };
  if (summary.lastRound) {
    normalized.lastRound = {
      number: summary.lastRound.number,
      ...(summary.lastRound.roundId ? {roundId: summary.lastRound.roundId} : {}),
      ...(summary.lastRound.startedAt ? {startedAt: summary.lastRound.startedAt} : {}),
      ...(summary.lastRound.finishedAt ? {finishedAt: summary.lastRound.finishedAt} : {}),
      ...(summary.lastRound.effort ? {effort: summary.lastRound.effort} : {}),
    };
  }
  if (runtime?.pid !== null && runtime?.pid !== undefined) {
    normalized.runtime = {
      pid: runtime.pid,
      manualActionRequired: Boolean(runtime.manualActionRequired),
    };
  }
  return normalized;
}

const viewField = (type, {required = true, nullable = false} = {}) =>
  Object.freeze({type, required, nullable});

// Nested shapes and top-level field types. The desktop TypeScript types and
// Rust structs are generated from this schema by
// scripts/generate-task-contract.mjs, so field names and nullability are
// declared once.
const TASK_VIEW_TYPES = Object.freeze({
  TaskUsage: Object.freeze({
    available: viewField('boolean', {nullable: true}),
    requests: viewField('integer'),
    inputTokens: viewField('integer', {nullable: true}),
    outputTokens: viewField('integer', {nullable: true}),
    estimatedCostCny: viewField('number', {nullable: true}),
    costComplete: viewField('boolean'),
    warnings: viewField('string[]'),
  }),
  TaskDetailUsage: Object.freeze({
    available: viewField('boolean', {nullable: true}),
    requests: viewField('integer', {nullable: true}),
    inputTokens: viewField('integer', {nullable: true}),
    outputTokens: viewField('integer', {nullable: true}),
    estimatedCostCny: viewField('number', {nullable: true}),
    costComplete: viewField('boolean', {nullable: true}),
    limitState: viewField('string', {nullable: true}),
    warnings: viewField('string[]'),
  }),
  UsageRound: Object.freeze({
    number: viewField('integer'),
    requests: viewField('integer'),
    inputTokens: viewField('integer'),
    outputTokens: viewField('integer'),
  }),
  TaskRound: Object.freeze({
    number: viewField('integer'),
    roundId: viewField('string', {nullable: true}),
    startedAt: viewField('string', {nullable: true}),
    finishedAt: viewField('string', {nullable: true}),
    maxTokens: viewField('integer', {nullable: true}),
    effort: viewField('string', {nullable: true}),
  }),
  TaskRuntime: Object.freeze({
    pid: viewField('integer', {nullable: true}),
    manualActionRequired: viewField('boolean', {nullable: true}),
  }),
});

const TASK_LIST_SCHEMA = Object.freeze({
  id: viewField('string'),
  status: viewField('string'),
  statusLabel: viewField('string', {nullable: true}),
  roundCount: viewField('integer'),
  live: viewField('boolean'),
  workspace: viewField('string'),
  workspaceMode: viewField('string', {nullable: true}),
  workspaceLabel: viewField('string', {nullable: true}),
  maxTokens: viewField('integer', {nullable: true}),
  accepted: viewField('boolean'),
  cleanupAuthorized: viewField('boolean', {nullable: true}),
  provider: viewField('string', {nullable: true}),
  model: viewField('string', {nullable: true}),
  error: viewField('string', {nullable: true}),
  runtimeHealth: viewField('string', {nullable: true}),
  createdAt: viewField('string', {nullable: true}),
  updatedAt: viewField('string', {nullable: true}),
  usage: viewField('TaskUsage', {nullable: true}),
  summary: viewField('string'),
  summaryTruncated: viewField('boolean', {required: false}),
  errorTruncated: viewField('boolean', {required: false}),
  effort: viewField('string', {required: false}),
  lastRound: viewField('integer', {required: false}),
  kind: viewField('string', {required: false}),
  batchId: viewField('string', {required: false, nullable: true}),
  shardId: viewField('string', {required: false, nullable: true}),
});

const TASK_DETAIL_SCHEMA = Object.freeze({
  id: viewField('string'),
  status: viewField('string'),
  statusLabel: viewField('string', {nullable: true}),
  roundCount: viewField('integer'),
  live: viewField('boolean'),
  workspace: viewField('string'),
  workspaceMode: viewField('string', {nullable: true}),
  workspaceLabel: viewField('string', {nullable: true}),
  maxTokens: viewField('integer', {nullable: true}),
  accepted: viewField('boolean'),
  cleanupAuthorized: viewField('boolean', {nullable: true}),
  provider: viewField('string', {nullable: true}),
  model: viewField('string', {nullable: true}),
  error: viewField('string', {nullable: true}),
  runtimeHealth: viewField('string', {nullable: true}),
  createdAt: viewField('string', {nullable: true}),
  updatedAt: viewField('string', {nullable: true}),
  usage: viewField('TaskDetailUsage', {nullable: true}),
  branch: viewField('string', {nullable: true}),
  baseCommit: viewField('string', {nullable: true}),
  worktreeStatus: viewField('string', {nullable: true}),
  roundId: viewField('string', {nullable: true}),
  manualActionRequired: viewField('boolean', {nullable: true}),
  runtimePhase: viewField('string', {nullable: true}),
  dataDirectory: viewField('string', {nullable: true}),
  report: viewField('string', {nullable: true}),
  canRework: viewField('boolean', {nullable: true}),
  reworkBlockedReason: viewField('string', {nullable: true}),
  lastEvent: viewField('event', {nullable: true}),
  eventCount: viewField('integer', {nullable: true}),
  runtimeReady: viewField('boolean', {nullable: true}),
  acceptedAt: viewField('string', {nullable: true}),
  resultPreview: viewField('string', {nullable: true}),
  resultPreviewChars: viewField('integer', {nullable: true}),
  resultTotalChars: viewField('integer', {nullable: true}),
  resultPreviewComplete: viewField('boolean', {nullable: true}),
  resultPreviewTruncated: viewField('boolean', {nullable: true}),
  resultFinishReason: viewField('string', {nullable: true}),
  lastRound: viewField('TaskRound', {nullable: true}),
  usageRounds: viewField('UsageRound[]'),
  sourceWorkspace: viewField('string', {required: false}),
  sessionId: viewField('string', {required: false}),
  runtime: viewField('TaskRuntime', {required: false}),
  summaryTruncated: viewField('boolean', {required: false}),
  errorTruncated: viewField('boolean', {required: false}),
  effort: viewField('string', {required: false}),
  kind: viewField('string', {required: false}),
  batchId: viewField('string', {required: false, nullable: true}),
  shardId: viewField('string', {required: false, nullable: true}),
});

/** Field schema shared by the contract fixture, TypeScript, and Rust generators. */
export const TASK_VIEW_SCHEMA = Object.freeze({
  types: TASK_VIEW_TYPES,
  list: TASK_LIST_SCHEMA,
  detail: TASK_DETAIL_SCHEMA,
});

function contractShape(fields) {
  return Object.freeze({
    required: Object.freeze(Object.keys(fields).filter(name => fields[name].required)),
    optional: Object.freeze(Object.keys(fields).filter(name => !fields[name].required)),
  });
}

/**
 * The one task-view field contract. `required` fields are present in every
 * serialized response of that shape; `optional` fields appear only when their
 * source exists (research tasks, a live PID, an alternative workspace).
 * `scripts/generate-task-contract.mjs` and the Rust fixture test read this to
 * keep JS, Rust, and Vue from drifting apart.
 */
export const TASK_VIEW_CONTRACT = Object.freeze({
  list: contractShape(TASK_LIST_SCHEMA),
  detail: contractShape(TASK_DETAIL_SCHEMA),
});

export const TASK_LIST_FIELDS = Object.freeze([
  ...TASK_VIEW_CONTRACT.list.required,
  ...TASK_VIEW_CONTRACT.list.optional,
]);

export const TASK_DETAIL_FIELDS = Object.freeze([
  ...TASK_VIEW_CONTRACT.detail.required,
  ...TASK_VIEW_CONTRACT.detail.optional,
]);
