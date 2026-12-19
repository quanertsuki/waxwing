// The desktop type, request, and Rust task contracts are generated from the
// same view schema and operation catalogue. Regenerating is the only way they
// should change.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {
  buildDesktopConstants,
  buildTaskViewContract,
  CONTRACT_RUST_PATH,
  CONTRACT_TYPES_PATH,
  renderContractTypes,
  renderRustContract,
} from '../../scripts/generate-task-contract.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const API_PATH = path.join(ROOT, 'desktop', 'src', 'api.ts');
const TASKS_RS_PATH = path.join(ROOT, 'desktop', 'src-tauri', 'src', 'tasks.rs');

test('the committed desktop types match the generated contract', () => {
  const committed = fs.readFileSync(CONTRACT_TYPES_PATH, 'utf8');
  assert.equal(committed, renderContractTypes(),
    'run node scripts/generate-task-contract.mjs after changing the task view');
});

test('the committed Rust contract matches the generated contract', () => {
  const committed = fs.readFileSync(CONTRACT_RUST_PATH, 'utf8');
  assert.equal(committed, renderRustContract(),
    'run node scripts/generate-task-contract.mjs after changing the task view');
});

test('every fixture field appears in the generated desktop interface', () => {
  const fixture = buildTaskViewContract();
  const generated = renderContractTypes();
  const taskBlock = generated.slice(generated.indexOf('export interface Task {'),
    generated.indexOf('export interface TaskDetail {'));
  const detailStart = generated.indexOf('export interface TaskDetail {');
  const detailBlock = generated.slice(detailStart, generated.indexOf('export interface UsageLimitsOverride {'));
  for (const field of Object.keys(fixture.list)) {
    assert.match(taskBlock, new RegExp(`\\b${field}\\??:`), `Task.${field}`);
  }
  for (const field of Object.keys(fixture.detail)) {
    assert.match(detailBlock, new RegExp(`\\b${field}\\??:`), `TaskDetail.${field}`);
  }
});

test('generated request inputs cover every catalogue field and bound', () => {
  const generated = renderContractTypes();
  const constants = buildDesktopConstants();
  assert.ok(generated.includes(`export const DEFAULT_PAGE_LIMIT = ${constants.defaultPageLimit};`));
  assert.ok(generated.includes(`export const MAX_PAGE_LIMIT = ${constants.maxPageLimit};`));
  assert.ok(generated.includes(`export const WORKSPACE_MODES = ${JSON.stringify(constants.workspaceModes)} as const;`));
  assert.ok(generated.includes(`export const TASK_VIEWS = ${JSON.stringify(constants.taskViews)} as const;`));

  const createStart = generated.indexOf('export interface CreateTaskInput {');
  const createBlock = generated.slice(createStart, generated.indexOf('export interface ReworkInput {'));
  for (const field of ['workspace', 'prompt', 'plan', 'criteria', 'maxTokens', 'effort',
    'usageLimits', 'workspaceMode', 'provider']) {
    assert.match(createBlock, new RegExp(`\\b${field}\\??:`), `CreateTaskInput.${field}`);
  }
  const reworkStart = generated.indexOf('export interface ReworkInput {');
  const reworkBlock = generated.slice(reworkStart, generated.indexOf('export interface AcceptTaskInput {'));
  for (const field of ['id', 'prompt', 'maxTokens', 'effort', 'usageLimits',
    'overrideLimits', 'overrideReason']) {
    assert.match(reworkBlock, new RegExp(`\\b${field}\\??:`), `ReworkInput.${field}`);
  }
  const statusStart = generated.indexOf('export interface TaskStatusInput {');
  const statusBlock = generated.slice(statusStart, generated.indexOf('export interface CreateTaskInput {'));
  for (const field of ['id', 'view', 'offset', 'limit']) {
    assert.match(statusBlock, new RegExp(`\\b${field}\\??:`), `TaskStatusInput.${field}`);
  }
});

test('generated Rust models carry the full task view contract', () => {
  const rust = renderRustContract();
  assert.match(rust, /pub const DEFAULT_PAGE_LIMIT: u64 = 2000;/);
  assert.match(rust, /pub const MAX_PAGE_LIMIT: u64 = 4000;/);
  assert.match(rust, /pub const TASK_VIEWS: &\[&str\] = &\["summary"/);
  const detailBlock = rust.slice(rust.indexOf('pub struct TaskDetail {'));
  for (const field of ['kind', 'batch_id', 'shard_id', 'summary_truncated',
    'error_truncated', 'usage_rounds', 'result_preview']) {
    assert.match(detailBlock, new RegExp(`pub ${field}:`), `TaskDetail.${field}`);
  }
  assert.match(rust, /deny_unknown_fields\)\]\npub struct TaskDetail \{/);
  const tasksSource = fs.readFileSync(TASKS_RS_PATH, 'utf8');
  assert.doesNotMatch(tasksSource, /pub struct Task\b/, 'tasks.rs must use the generated Task model');
  assert.doesNotMatch(tasksSource, /pub struct TaskDetail\b/, 'tasks.rs must use the generated TaskDetail model');
  assert.doesNotMatch(tasksSource, /const TASK_FIELDS/, 'tasks.rs must not mirror contract fields by hand');
  assert.match(tasksSource, /use crate::contract::\{Task, TaskDetail\};/);
});

test('the desktop call layer defines task types only once', () => {
  const source = fs.readFileSync(API_PATH, 'utf8');
  assert.match(source, /from '\.\/contract\.generated'/, 'api.ts imports the generated types');
  for (const name of ['Task', 'TaskDetail', 'TaskUsage', 'TaskRound',
    'CreateTaskInput', 'ReworkInput', 'UsageLimitsOverride']) {
    assert.doesNotMatch(source, new RegExp(`interface ${name}\\b`),
      `api.ts must not redeclare ${name}`);
  }
  assert.match(source, /DEFAULT_PAGE_LIMIT/, 'api.ts reads the generated page limit');
  assert.match(source, /export const api = \{/, 'api.ts is the single call layer');
});
