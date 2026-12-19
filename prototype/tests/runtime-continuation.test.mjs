// Continuation evidence decides whether a task whose Worker is gone may start
// another round in a new runtime. These cases drive the module through its
// interface with explicit runtime facts and identity verdicts.
import test from 'node:test';
import assert from 'node:assert/strict';
import {RuntimeContinuation} from '../../src/runtime/continuation.mjs';

const ID = 'task-0123456789ab';

function continuationFor({
  handle = null,
  record = null,
  identity = null,
  lease = null,
  taskExtra = {},
  identityThrows = null,
} = {}) {
  const calls = {persisted: 0, identity: 0, lease: 0};
  const continuation = new RuntimeContinuation({
    runtime: {facts: () => handle},
    readPersistedRecord: () => {
      calls.persisted += 1;
      return record;
    },
    verifyIdentity: () => {
      calls.identity += 1;
      if (identityThrows) throw identityThrows;
      return identity;
    },
    verifyWorkspaceLease: () => {
      calls.lease += 1;
      return lease;
    },
  });
  const task = {id: ID, sessionId: 'session-1', ...taskExtra};
  return {continuation, calls, task};
}

test('a retained exited handle answers without reading runtime.json or inspecting the process', () => {
  const handle = {
    closing: false,
    live: false,
    exitConfirmed: true,
    unreworkableReason: null,
    pid: 42,
  };
  const {continuation, calls, task} = continuationFor({handle});
  const facts = continuation.facts(task);
  assert.deepEqual({
    closing: facts.closing,
    live: facts.live,
    unreworkableReason: facts.unreworkableReason,
  }, {closing: false, live: false, unreworkableReason: null});
  assert.equal(calls.persisted, 0);
  assert.equal(calls.identity, 0);
  assert.equal(calls.lease, 0);

  assert.equal(facts.continuationRefusal, null);
  assert.equal(calls.persisted, 0);
  assert.equal(calls.identity, 0);
  assert.equal(calls.lease, 1);
  assert.equal(facts.continuationRefusal, null);
  assert.equal(calls.lease, 1, 'the verdict is cached for repeated reads');
});

test('an untrusted retained handle keeps its own reason', () => {
  const handle = {
    closing: false,
    live: false,
    exitConfirmed: true,
    unreworkableReason: 'Runtime ACK timeout; the old session is untrusted',
    pid: 42,
  };
  const {continuation, task} = continuationFor({handle});
  assert.equal(
    continuation.facts(task).continuationRefusal,
    'Runtime ACK timeout; the old session is untrusted',
  );
});

test('after a restart a verified dead process passes and an alive one refuses', () => {
  const dead = continuationFor({
    record: {pid: 42, phase: 'exited'},
    identity: {verified: false, alive: false, reason: 'recorded PID is not running'},
  });
  assert.equal(dead.continuation.facts(dead.task).continuationRefusal, null);
  assert.equal(dead.calls.identity, 1);

  const running = continuationFor({
    record: {pid: 42, phase: 'exited'},
    identity: {verified: true, alive: true, actual: {pid: 9999}, reason: 'match'},
  });
  assert.equal(
    running.continuation.facts(running.task).continuationRefusal,
    'The original runtime is still running (PID 9999); close it before reworking this task',
  );

  const unverifiedAlive = continuationFor({
    record: {pid: 42, phase: 'exited'},
    identity: {verified: false, alive: true, actual: {pid: 9999}, reason: 'command line unreadable'},
  });
  assert.match(
    unverifiedAlive.continuation.facts(unverifiedAlive.task).continuationRefusal,
    /could not be verified/,
  );
});

test('missing records and identity failures never prove the old process exited', () => {
  const missing = continuationFor({});
  assert.match(
    missing.continuation.facts(missing.task).continuationRefusal,
    /Cannot confirm the original runtime exited/,
  );

  const failed = continuationFor({
    record: {pid: 42},
    identityThrows: new Error('process table unavailable'),
  });
  assert.match(
    failed.continuation.facts(failed.task).continuationRefusal,
    /Cannot confirm the original runtime exited/,
  );
});

test('an unverified residual runtime asks for manual resolution before reconsidering', () => {
  const {continuation, task} = continuationFor({
    record: {pid: 55, manualActionRequired: true},
  });
  assert.equal(
    continuation.facts(task).continuationRefusal,
    'The old runtime is unverified (PID 55); resolve that process manually before reworking this task',
  );
});

test('a removed worktree refuses continuation in the verified dead-process path', () => {
  const {continuation, task} = continuationFor({
    record: {pid: 42},
    identity: {verified: false, alive: false, reason: 'gone'},
    lease: {mode: 'worktree', status: 'removed', expectedRoot: 'workspace-path'},
  });
  assert.equal(
    continuation.facts(task).continuationRefusal,
    "The task's worktree is gone (workspace-path); create a new task for follow-up work",
  );
});
