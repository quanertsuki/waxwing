// Direct contract tests for the shared bounded wait loop used by task and
// research status waits.
import test from 'node:test';
import assert from 'node:assert/strict';
import {pollUntilSettled} from '../../src/tasks/wait-loop.mjs';

test('pollUntilSettled returns immediately when the first check is settled', async () => {
  let clock = 1000;
  let waits = 0;
  const result = await pollUntilSettled({
    timeoutSeconds: 7,
    isSettled: async () => true,
    waitForChange: async () => { waits++; },
    now: () => clock,
  });
  assert.deepEqual(result, {timedOut: false, timeoutSeconds: 7, waitedMs: 0});
  assert.equal(waits, 0);
});

test('pollUntilSettled passes the remaining time to each wait and reports waited time', async () => {
  let clock = 1000;
  let checks = 0;
  const remainingSeen = [];
  const result = await pollUntilSettled({
    timeoutSeconds: 5,
    isSettled: async () => {
      checks++;
      return checks === 3;
    },
    waitForChange: async remaining => {
      remainingSeen.push(remaining);
      clock += checks === 1 ? 1500 : 500;
    },
    now: () => clock,
  });
  assert.deepEqual(remainingSeen, [5000, 3500]);
  assert.deepEqual(result, {timedOut: false, timeoutSeconds: 5, waitedMs: 2000});
  assert.equal(checks, 3);
});

test('pollUntilSettled times out at the deadline without waiting again', async () => {
  let clock = 0;
  const remainingSeen = [];
  const result = await pollUntilSettled({
    timeoutSeconds: 2,
    isSettled: async () => false,
    waitForChange: async remaining => {
      remainingSeen.push(remaining);
      clock += 1000;
    },
    now: () => clock,
  });
  assert.deepEqual(remainingSeen, [2000, 1000]);
  assert.deepEqual(result, {timedOut: true, timeoutSeconds: 2, waitedMs: 2000});
});

test('pollUntilSettled handles a zero timeout and fractional seconds', async () => {
  let waits = 0;
  const zero = await pollUntilSettled({
    timeoutSeconds: 0,
    isSettled: async () => false,
    waitForChange: async () => { waits++; },
    now: () => 42,
  });
  assert.deepEqual(zero, {timedOut: true, timeoutSeconds: 0, waitedMs: 0});
  assert.equal(waits, 0);

  let clock = 500;
  const fractional = await pollUntilSettled({
    timeoutSeconds: 0.25,
    isSettled: async () => false,
    waitForChange: async remaining => {
      assert.equal(remaining, 250);
      clock += 250;
    },
    now: () => clock,
  });
  assert.deepEqual(fractional, {timedOut: true, timeoutSeconds: 0.25, waitedMs: 250});
});

test('pollUntilSettled propagates errors from the check and the wait', async () => {
  await assert.rejects(
    pollUntilSettled({
      timeoutSeconds: 1,
      isSettled: async () => { throw new Error('check failed'); },
      waitForChange: async () => {},
    }),
    /check failed/,
  );
  await assert.rejects(
    pollUntilSettled({
      timeoutSeconds: 1,
      isSettled: async () => false,
      waitForChange: async () => { throw new Error('wait failed'); },
    }),
    /wait failed/,
  );
});

test('pollUntilSettled defaults the clock to Date.now', async () => {
  const before = Date.now();
  const result = await pollUntilSettled({
    timeoutSeconds: 1,
    isSettled: async () => true,
    waitForChange: async () => {},
  });
  const after = Date.now();
  assert.equal(result.timedOut, false);
  assert.ok(result.waitedMs >= 0 && result.waitedMs <= after - before);
});
