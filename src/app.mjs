// Public composition root. `createManager` assembles the deepened modules
// exported below; prototype/ keeps deprecated 0.1 forwarding entries only.
export {createManager} from './manager.mjs';
export {TaskLifecycle} from './tasks/lifecycle.mjs';
export {TaskTransaction} from './tasks/transaction.mjs';
export {
  statusLabel,
  normalizeTaskDetail,
  taskListView,
  taskPageView,
  taskSummaryView,
  workspaceLabel,
} from './tasks/view.mjs';
export {WorkspaceLeaseManager} from './workspace/lease-manager.mjs';
export {Runtime, roundTimeouts} from './runtime/module.mjs';
export {RuntimeSettlement} from './runtime/settlement.mjs';
export {UsageModule} from './usage/module.mjs';
export {TaskCommandModule} from './tasks/command.mjs';
export {TaskRework} from './tasks/rework.mjs';
export {ExecutionPolicy} from './tasks/execution-policy.mjs';
export {
  blockReason,
  completeLimits,
  decideRework,
  effectiveLimits,
  evaluateLimits,
  mergeLimits,
  overrideEvent,
  parseOverride,
  unavailableUsageSnapshot,
  validateLimits,
} from './usage/policy.mjs';
export {ResearchBatchService} from './research/service.mjs';
export {
  aggregateBatchStatus,
  countByShardStatus,
  isActiveBatch,
  isTerminalBatch,
  shardTransition,
} from './research/state.mjs';
