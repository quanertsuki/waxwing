// The create command keeps its validation order; rework no longer lives here.
// These cases run directly through TaskCommandModule and through the manager
// so the production wiring is exercised.
import test from 'node:test';
import assert from 'node:assert/strict';
// Isolation must load before manager/common so the data root is fixed.
import './isolate.mjs';
import {createManager} from '../../src/manager.mjs';
import {TaskCommandModule} from '../../src/tasks/command.mjs';

async function rejected(manager, request, pattern) {
  await assert.rejects(manager.action('create', request), pattern);
  assert.deepEqual(await manager.action('list'), [], 'a rejected create writes no task');
}

test('create rejects prompt, budget, effort, and limits before any task is written', async () => {
  const manager = createManager();
  try {
    await rejected(manager, {prompt: '   '}, /Nonempty prompt/);
    await rejected(manager, {prompt: 'work', maxTokens: 0}, /maxTokens must be a positive safe integer/);
    await rejected(manager, {prompt: 'work', effort: 'low'}, /effort must be one of high, max/);
    await rejected(
      manager,
      {prompt: 'work', usageLimits: {enabled: 'yes'}},
      /usageLimits\.enabled must be a boolean/,
    );
  } finally {
    await manager.shutdown();
  }
});

test('limits distinguishes inherited and explicit usage limit requests', () => {
  const calls = [];
  const command = new TaskCommandModule({
    limitsForRequest: (...args) => {
      calls.push(args);
      return args.length === 1 ? {enabled: false} : args[1];
    },
  });
  const task = {id: 'task-0123456789ab'};
  assert.deepEqual(command.limits(task), {enabled: false});
  assert.deepEqual(command.limits(task, undefined), {enabled: false});
  assert.deepEqual(command.limits(task, {enabled: true}), {enabled: true});
  assert.equal(calls.length, 3);
  assert.equal(calls[0].length, 1);
  assert.equal(calls[1].length, 1);
  assert.equal(calls[2].length, 2);
  assert.equal(calls[2][1].enabled, true);
});

test('validateCreate checks shutdown before limits and returns only validated fields', () => {
  const order = [];
  let blocked = 'Manager is shutting down';
  const command = new TaskCommandModule({
    limitsForRequest: (_task, value) => {
      order.push('limits');
      return value === undefined ? {enabled: false} : value;
    },
    canStart: () => {
      order.push('canStart');
      return blocked;
    },
  });
  assert.throws(
    () => command.validateCreate({prompt: 'work', maxTokens: 16}),
    error => error.code === 'CREATE_BLOCKED' && error.message === blocked,
  );
  assert.deepEqual(order, ['canStart']);

  blocked = null;
  const validated = command.validateCreate({
    prompt: 'work',
    maxTokens: 128,
    effort: 'max',
    usageLimits: {enabled: true},
    ignored: 'field',
  });
  assert.deepEqual(validated, {
    prompt: 'work',
    usageLimits: {enabled: true},
    maxTokens: 128,
    effort: 'max',
  });
  assert.deepEqual(order, ['canStart', 'canStart', 'limits']);

  order.length = 0;
  assert.deepEqual(command.validateCreate({prompt: 'work'}).usageLimits, {enabled: false});
  assert.deepEqual(order, ['canStart', 'limits']);
});

test('create runs preflight after validation and merges its resolved fields', () => {
  const calls = [];
  const command = new TaskCommandModule({
    limitsForRequest: () => ({enabled: false}),
    canStart: () => null,
    preflight: ({request, taskId, validated, prompt, usageLimits}) => {
      calls.push({request, taskId, validated, prompt, usageLimits});
      return {
        workspace: '/resolved',
        provider: {name: 'provider', type: 'openai-chat'},
        maxTokens: 64,
        effort: null,
      };
    },
  });
  const request = {workspace: '/raw', prompt: 'work'};
  const result = command.create(request, {taskId: 'task-0123456789ab'});
  assert.deepEqual(result, {
    taskId: 'task-0123456789ab',
    prompt: 'work',
    usageLimits: {enabled: false},
    workspace: '/resolved',
    provider: {name: 'provider', type: 'openai-chat'},
    maxTokens: 64,
    effort: null,
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].request, request);
  assert.equal(calls[0].taskId, 'task-0123456789ab');
  assert.deepEqual(calls[0].validated, {
    prompt: 'work',
    usageLimits: {enabled: false},
    maxTokens: undefined,
    effort: undefined,
  });
  assert.equal(calls[0].prompt, 'work');
  assert.deepEqual(calls[0].usageLimits, {enabled: false});
});

test('create requires preflight and accepts a per-call preflight override', () => {
  const missing = new TaskCommandModule({limitsForRequest: () => ({enabled: false})});
  assert.throws(
    () => missing.create({prompt: 'work'}, {taskId: 'task-0123456789ab'}),
    error => error.code === 'PREFLIGHT_REQUIRED',
  );

  const calls = [];
  const command = new TaskCommandModule({
    limitsForRequest: () => ({enabled: false}),
    canStart: () => null,
    preflight: () => {
      throw new Error('the constructor preflight must not run');
    },
  });
  const result = command.create(
    {prompt: 'work'},
    {
      taskId: 'task-0123456789ab',
      preflight: ({taskId}) => {
        calls.push(taskId);
        return {workspace: '/override'};
      },
    },
  );
  assert.equal(result.workspace, '/override');
  assert.deepEqual(calls, ['task-0123456789ab']);
});
