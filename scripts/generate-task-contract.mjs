#!/usr/bin/env node
// Generate the shared desktop contract from the real view functions, the view
// schema, and the operation catalogue. The task-view fixture is compared in JS,
// the TypeScript file is imported by the desktop, and the Rust file is compiled
// into the Tauri binary and deserializes the same fixture.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {
  normalizeTaskDetail,
  taskListView,
  taskSummaryView,
  TASK_VIEW_SCHEMA,
} from '../src/tasks/view.mjs';
import {
  DEFAULT_CLIENT_TIMEOUT_MS,
  DEFAULT_WORKSPACE_MODE,
  EFFORTS,
  MAX_CLIENT_TIMEOUT_MS,
  MAX_WAIT_SECONDS,
  operationByName,
  PAGINATED_VIEWS,
  TASK_VIEWS,
  WORKSPACE_MODES,
} from '../src/operations/catalogue.mjs';
import {DEFAULT_PAGE_LIMIT, MAX_PAGE_LIMIT} from '../src/view/page.mjs';
import {DEFAULT_PROVIDER_NAME} from '../src/providers/registry.mjs';
import {DEFAULT_LIMITS} from '../src/config/service.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const CONTRACT_FIXTURE_PATH = path.join(
  HERE, '..', 'prototype', 'tests', 'fixtures', 'task-view-contract.json',
);
export const CONTRACT_TYPES_PATH = path.join(
  HERE, '..', 'desktop', 'src', 'contract.generated.ts',
);
export const CONTRACT_RUST_PATH = path.join(
  HERE, '..', 'desktop', 'src-tauri', 'src', 'contract.rs',
);

const TASK = Object.freeze({
  id: 'task-0123456789ab',
  status: 'awaiting_review',
  rounds: [{
    number: 1,
    roundId: 'round-1',
    startedAt: '2026-10-28T01:00:00.000Z',
    finishedAt: '2026-10-28T01:02:00.000Z',
    maxTokens: 4096,
    effort: 'high',
    result: {text: 'bounded result', finishReason: 'completed'},
  }],
  workspace: 'C:/work/task',
  workspaceLease: {
    mode: 'worktree',
    status: 'active',
    branch: 'waxwing/task-0123456789ab',
    baseCommit: '0123456789abcdef0123456789abcdef01234567',
    sourceWorkspace: 'C:/work/source',
  },
  sourceWorkspace: 'C:/work/source',
  provider: {name: 'fixture'},
  model: 'fixture-model',
  acceptance: null,
  maxTokens: 4096,
  cleanupAuthorized: true,
  live: true,
  createdAt: '2026-10-28T00:59:00.000Z',
  updatedAt: '2026-10-28T01:02:01.000Z',
  sessionId: 'session-1',
  runtime: {pid: 4242, phase: 'running', health: 'healthy', manualActionRequired: false},
  runtimeReady: true,
  lastEvent: {sequence: 7, type: 'result'},
  eventCount: 7,
});

const LIST_USAGE = Object.freeze({
  available: true,
  requests: 2,
  inputTokens: 10,
  outputTokens: 20,
  estimatedCostCny: 0.25,
  costComplete: true,
  warnings: [],
});

const STATUS_USAGE = Object.freeze({
  ...LIST_USAGE,
  limitState: 'disabled',
});

/** Build the exact fixture object; exported so the test can regenerate it. */
export function buildTaskViewContract() {
  const list = taskListView(TASK, {
    summary: {text: 'bounded preview', truncated: false},
    usage: LIST_USAGE,
    runtimeHealth: 'healthy',
    effort: 'high',
    workspaceMode: 'worktree',
    error: null,
  });
  const listBase = taskListView(TASK, {
    summary: null,
    usage: LIST_USAGE,
    runtimeHealth: 'healthy',
    effort: 'high',
    workspaceMode: 'worktree',
    error: null,
  });
  const summary = taskSummaryView(TASK, {
    listView: listBase,
    usageRounds: [{number: 1, requests: 2, inputTokens: 10, outputTokens: 20}],
    statusUsage: STATUS_USAGE,
    resultPreview: 'bounded result',
    resultTotalChars: 100,
    reworkBlockedReason: 'runtime is live',
    runtime: TASK.runtime,
    runtimeHealth: 'healthy',
    effort: 'high',
    workspaceMode: 'worktree',
    sourceWorkspace: TASK.sourceWorkspace,
    dataDirectory: 'C:/data/runs/task-0123456789ab',
    report: 'C:/data/reports/task-0123456789ab.md',
    error: null,
  });
  return {list, detail: normalizeTaskDetail(TASK, summary, TASK.runtime)};
}

/** Constants shared by the TypeScript desktop and Rust commands. */
export function buildDesktopConstants() {
  return {
    defaultPageLimit: DEFAULT_PAGE_LIMIT,
    maxPageLimit: MAX_PAGE_LIMIT,
    defaultView: operationByName('status').fields.view.schema.default,
    taskViews: [...TASK_VIEWS],
    paginatedViews: [...PAGINATED_VIEWS],
    efforts: [...EFFORTS],
    workspaceModes: [...WORKSPACE_MODES],
    defaultWorkspaceMode: DEFAULT_WORKSPACE_MODE,
    defaultProviderName: DEFAULT_PROVIDER_NAME,
    defaultUsageLimits: {...DEFAULT_LIMITS},
    defaultClientTimeoutMs: DEFAULT_CLIENT_TIMEOUT_MS,
    maxClientTimeoutMs: MAX_CLIENT_TIMEOUT_MS,
    maxWaitSeconds: MAX_WAIT_SECONDS,
    mcpMaxWaitSeconds: operationByName('wait').mcpMaxima.timeoutSeconds,
  };
}

/** Request interfaces generated for the desktop's task commands. */
export const DESKTOP_REQUEST_INTERFACES = Object.freeze({
  status: 'TaskStatusInput',
  create: 'CreateTaskInput',
  rework: 'ReworkInput',
  accept: 'AcceptTaskInput',
  cancel: 'CancelTaskInput',
  close: 'CloseTaskInput',
  cleanup_worktree: 'CleanupWorktreeInput',
});

export const USAGE_LIMITS_OVERRIDE_FIELDS = Object.freeze(
  Object.keys(operationByName('settings_save').fields.usageLimits.schema.properties),
);

function baseTsType(type) {
  if (type === 'string') return 'string';
  if (type === 'boolean') return 'boolean';
  if (type === 'integer' || type === 'number') return 'number';
  if (type === 'event') return 'Record<string, unknown>';
  if (type === 'string[]') return 'string[]';
  if (type.endsWith('[]')) {
    const item = type.slice(0, -2);
    if (!Object.hasOwn(TASK_VIEW_SCHEMA.types, item)) {
      throw new Error(`Unknown generated view type: ${type}`);
    }
    return `${item}[]`;
  }
  if (!Object.hasOwn(TASK_VIEW_SCHEMA.types, type)) {
    throw new Error(`Unknown generated view type: ${type}`);
  }
  return type;
}

function tsViewFieldType(field) {
  const type = baseTsType(field.type);
  return field.nullable ? `${type} | null` : type;
}

function renderTsInterface(name, fields) {
  const lines = [`export interface ${name} {`];
  for (const [key, field] of Object.entries(fields)) {
    const optional = field.required === false ? '?' : '';
    lines.push(`  ${key}${optional}: ${tsViewFieldType(field)};`);
  }
  lines.push('}', '');
  return lines;
}

function schemaTsType(schema, key, operation) {
  if (schema.type === 'string') {
    if (Array.isArray(schema.enum)) return schema.enum.map(value => JSON.stringify(value)).join(' | ');
    return 'string';
  }
  if (schema.type === 'integer' || schema.type === 'number') return 'number';
  if (schema.type === 'boolean') return 'boolean';
  if (schema.type === 'array') return `${schemaTsType(schema.items, key, operation)}[]`;
  if (schema.type === 'object') {
    if (key === 'usageLimits') {
      return operation === 'settings_save' ? 'UsageLimits' : 'UsageLimitsOverride';
    }
    return 'Record<string, unknown>';
  }
  throw new Error(`Unsupported desktop request schema for ${operation}.${key}: ${schema.type}`);
}

function renderRequestInterface(name, operationName) {
  const spec = operationByName(operationName);
  if (!spec) throw new Error(`Unknown desktop operation: ${operationName}`);
  const lines = [`export interface ${name} {`];
  for (const key of spec.order) {
    const descriptor = spec.fields[key];
    if (!descriptor) throw new Error(`Operation ${operationName} references missing field ${key}`);
    const optional = spec.required.includes(key) ? '' : '?';
    lines.push(`  ${key}${optional}: ${schemaTsType(descriptor.schema, key, operationName)};`);
  }
  lines.push('}', '');
  return lines;
}

function renderUsageLimitsOverride() {
  const lines = ['export interface UsageLimitsOverride {'];
  for (const [key, schema] of Object.entries(
    operationByName('settings_save').fields.usageLimits.schema.properties,
  )) {
    lines.push(`  ${key}?: ${schemaTsType(schema, key, 'usage_limits_override')};`);
  }
  lines.push('}', '');
  return lines;
}

function literal(value) {
  return JSON.stringify(value);
}

/** Render the shared TypeScript contracts; the desktop imports these. */
export function renderContractTypes() {
  const constants = buildDesktopConstants();
  const blocks = [
    '// Generated by scripts/generate-task-contract.mjs from src/tasks/view.mjs and',
    '// src/operations/catalogue.mjs. Do not edit by hand; regenerate after changing',
    '// either source. The Rust contract is generated from the same inputs.',
    '',
    'export interface TaskEvent {',
    '  [key: string]: unknown;',
    '}',
    '',
    `export const DEFAULT_PAGE_LIMIT = ${literal(constants.defaultPageLimit)};`,
    `export const MAX_PAGE_LIMIT = ${literal(constants.maxPageLimit)};`,
    `export const DEFAULT_VIEW = ${literal(constants.defaultView)};`,
    `export const TASK_VIEWS = ${literal(constants.taskViews)} as const;`,
    `export type TaskView = (typeof TASK_VIEWS)[number];`,
    `export const PAGINATED_VIEWS = ${literal(constants.paginatedViews)} as const;`,
    `export const EFFORTS = ${literal(constants.efforts)} as const;`,
    `export type TaskEffort = (typeof EFFORTS)[number];`,
    `export const WORKSPACE_MODES = ${literal(constants.workspaceModes)} as const;`,
    `export type WorkspaceMode = (typeof WORKSPACE_MODES)[number];`,
    `export const DEFAULT_WORKSPACE_MODE = ${literal(constants.defaultWorkspaceMode)};`,
    `export const DEFAULT_PROVIDER_NAME = ${literal(constants.defaultProviderName)};`,
    `export const DEFAULT_USAGE_LIMITS = ${JSON.stringify(constants.defaultUsageLimits)} as const;`,
    `export const DEFAULT_CLIENT_TIMEOUT_MS = ${literal(constants.defaultClientTimeoutMs)};`,
    `export const MAX_CLIENT_TIMEOUT_MS = ${literal(constants.maxClientTimeoutMs)};`,
    `export const MAX_WAIT_SECONDS = ${literal(constants.maxWaitSeconds)};`,
    `export const MCP_MAX_WAIT_SECONDS = ${literal(constants.mcpMaxWaitSeconds)};`,
    '',
    ...Object.entries(TASK_VIEW_SCHEMA.types).flatMap(([name, fields]) =>
      renderTsInterface(name, fields)),
    ...renderTsInterface('Task', TASK_VIEW_SCHEMA.list),
    ...renderTsInterface('TaskDetail', TASK_VIEW_SCHEMA.detail),
    ...renderUsageLimitsOverride(),
    ...Object.entries(DESKTOP_REQUEST_INTERFACES).flatMap(([operation, name]) =>
      renderRequestInterface(name, operation)),
  ];
  return blocks.join('\n');
}

function snakeCase(name) {
  return name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
}

function rustBaseType(type) {
  if (type === 'string') return 'String';
  if (type === 'boolean') return 'bool';
  if (type === 'integer') return 'u64';
  if (type === 'number') return 'f64';
  if (type === 'event') return 'serde_json::Value';
  if (type === 'string[]') return 'Vec<String>';
  if (type.endsWith('[]')) {
    const item = type.slice(0, -2);
    if (!Object.hasOwn(TASK_VIEW_SCHEMA.types, item)) {
      throw new Error(`Unknown generated view type: ${type}`);
    }
    return `Vec<${item}>`;
  }
  if (!Object.hasOwn(TASK_VIEW_SCHEMA.types, type)) {
    throw new Error(`Unknown generated view type: ${type}`);
  }
  return type;
}

function rustFieldType(field) {
  const base = rustBaseType(field.type);
  if (field.required === false || field.nullable) return `Option<${base}>`;
  return base;
}

function renderRustStruct(name, fields, {strict = false} = {}) {
  const lines = [
    '#[derive(Debug, Clone, Serialize, Deserialize)]',
    `#[serde(rename_all = "camelCase"${strict ? ', deny_unknown_fields' : ''})]`,
    `pub struct ${name} {`,
  ];
  for (const [key, field] of Object.entries(fields)) {
    lines.push('    #[serde(default)]');
    lines.push(`    pub ${snakeCase(key)}: ${rustFieldType(field)},`);
  }
  lines.push('}', '');
  return lines;
}

/** Render the Rust contract module compiled into the Tauri binary. */
export function renderRustContract() {
  const constants = buildDesktopConstants();
  const lines = [
    '// Generated by scripts/generate-task-contract.mjs from src/tasks/view.mjs and',
    '// src/operations/catalogue.mjs. Do not edit by hand; regenerate after changing',
    '// either source. The TypeScript contract is generated from the same inputs.',
    '#![allow(dead_code)]',
    '',
    'use serde::{Deserialize, Serialize};',
    '',
    `pub const DEFAULT_PAGE_LIMIT: u64 = ${constants.defaultPageLimit};`,
    `pub const MAX_PAGE_LIMIT: u64 = ${constants.maxPageLimit};`,
    `pub const DEFAULT_VIEW: &str = ${literal(constants.defaultView)};`,
    `pub const TASK_VIEWS: &[&str] = &[${constants.taskViews.map(literal).join(', ')}];`,
    `pub const PAGINATED_VIEWS: &[&str] = &[${constants.paginatedViews.map(literal).join(', ')}];`,
    `pub const EFFORTS: &[&str] = &[${constants.efforts.map(literal).join(', ')}];`,
    `pub const WORKSPACE_MODES: &[&str] = &[${constants.workspaceModes.map(literal).join(', ')}];`,
    `pub const DEFAULT_WORKSPACE_MODE: &str = ${literal(constants.defaultWorkspaceMode)};`,
    '',
    ...Object.entries(TASK_VIEW_SCHEMA.types).flatMap(([name, fields]) =>
      renderRustStruct(name, fields)),
    ...renderRustStruct('Task', TASK_VIEW_SCHEMA.list, {strict: true}),
    ...renderRustStruct('TaskDetail', TASK_VIEW_SCHEMA.detail, {strict: true}),
  ];
  return lines.join('\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const fixture = buildTaskViewContract();
  fs.writeFileSync(CONTRACT_FIXTURE_PATH, `${JSON.stringify(fixture, null, 2)}\n`);
  fs.writeFileSync(CONTRACT_TYPES_PATH, renderContractTypes());
  fs.writeFileSync(CONTRACT_RUST_PATH, renderRustContract());
  process.stdout.write(`Wrote ${CONTRACT_FIXTURE_PATH}\n`);
  process.stdout.write(`Wrote ${CONTRACT_TYPES_PATH}\n`);
  process.stdout.write(`Wrote ${CONTRACT_RUST_PATH}\n`);
}
