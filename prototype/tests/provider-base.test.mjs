// Direct contract tests for normalized provider events and the adapter base
// class that every provider type implements.
import test from 'node:test';
import assert from 'node:assert/strict';
import ProviderAdapterDefault, {
  PROVIDER_EVENTS,
  ProviderAdapter,
  stepStartEvent,
  usageEvent,
} from '../../src/providers/adapters/base.mjs';

test('normalized provider event types are frozen and stable', () => {
  assert.equal(ProviderAdapterDefault, ProviderAdapter);
  assert.deepEqual(PROVIDER_EVENTS, {
    stepStart: 'provider/step-start',
    usage: 'provider/usage',
  });
  assert.ok(Object.isFrozen(PROVIDER_EVENTS));
});

test('stepStartEvent keeps valid turn and step numbers and nulls the rest', () => {
  assert.deepEqual(stepStartEvent({time: 123, turn: 2, step: 3}), {
    type: 'provider/step-start',
    time: 123,
    data: {turn: 2, step: 3},
  });
  assert.deepEqual(stepStartEvent({time: 456, turn: '2', step: 1.5}), {
    type: 'provider/step-start',
    time: 456,
    data: {turn: null, step: null},
  });
  assert.deepEqual(stepStartEvent({time: 789}), {
    type: 'provider/step-start',
    time: 789,
    data: {turn: null, step: null},
  });
  const before = Date.now();
  const event = stepStartEvent();
  const after = Date.now();
  assert.ok(event.time >= before && event.time <= after);
  assert.deepEqual(event.data, {turn: null, step: null});
});

test('usageEvent normalizes token counts, totals, and identifying fields', () => {
  const event = usageEvent({
    time: 1000,
    id: 'response-1',
    provider: 'acme-official',
    model: 'deepseek-flash',
    turn: 1,
    step: 2,
    usage: {inputTokens: 10, cacheReadTokens: 5, cacheWriteTokens: 2, outputTokens: 3},
  });
  assert.deepEqual(event, {
    type: 'provider/usage',
    time: 1000,
    data: {
      id: 'response-1',
      provider: 'acme-official',
      model: 'deepseek-flash',
      turn: 1,
      step: 2,
      usage: {
        inputTokens: 10,
        cacheReadTokens: 5,
        cacheWriteTokens: 2,
        outputTokens: 3,
        totalTokens: 20,
      },
    },
  });

  const sanitized = usageEvent({
    id: '',
    provider: '',
    model: 42,
    turn: 1.25,
    step: '3',
    usage: {
      inputTokens: -5,
      cacheReadTokens: Number.NaN,
      cacheWriteTokens: Number.POSITIVE_INFINITY,
      outputTokens: '7',
      totalTokens: 12,
    },
  });
  assert.equal(sanitized.data.id, null);
  assert.equal(sanitized.data.provider, null);
  assert.equal(sanitized.data.model, null);
  assert.equal(sanitized.data.turn, null);
  assert.equal(sanitized.data.step, null);
  assert.deepEqual(sanitized.data.usage, {
    inputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    totalTokens: 12,
  });

  const reportedTotalIgnored = usageEvent({
    usage: {inputTokens: 1, outputTokens: 2, totalTokens: Number.NaN},
  });
  assert.equal(reportedTotalIgnored.data.usage.totalTokens, 3);
  const missingTotal = usageEvent({usage: {inputTokens: 1, comment: 'ignored'}});
  assert.deepEqual(missingTotal.data.usage, {
    inputTokens: 1,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    totalTokens: 1,
  });
});

test('usageEvent keeps a null usage record and defaults time to now', () => {
  const before = Date.now();
  const missing = usageEvent({id: 'only-an-id'});
  const after = Date.now();
  assert.ok(missing.time >= before && missing.time <= after);
  assert.equal(missing.type, PROVIDER_EVENTS.usage);
  assert.deepEqual(missing.data, {
    id: 'only-an-id',
    provider: null,
    model: null,
    turn: null,
    step: null,
    usage: null,
  });
  assert.equal(usageEvent({usage: ['not', 'an', 'object']}).data.usage, null);
  assert.equal(usageEvent({usage: 'tokens'}).data.usage, null);
});

test('ProviderAdapter validates config and exposes static and instance capabilities', () => {
  assert.throws(() => new ProviderAdapter(null), /config must be an object/);
  assert.throws(() => new ProviderAdapter('x'), /config must be an object/);
  assert.throws(() => new ProviderAdapter({}), /requires a name/);
  assert.throws(() => new ProviderAdapter({name: ''}), /requires a name/);
  assert.throws(() => new ProviderAdapter({name: 5}), /requires a name/);

  class PlainAdapter extends ProviderAdapter {}
  const plain = new PlainAdapter({name: 'plain', type: 'plain'});
  assert.equal(plain.name, 'plain');
  assert.equal(plain.config.type, 'plain');
  assert.deepEqual(PlainAdapter.capabilities(), {
    effort: false,
    tools: false,
    sessionContinuity: false,
    budgetPatch: false,
  });
  assert.deepEqual(plain.capabilities, PlainAdapter.capabilities());

  class ConfiguredAdapter extends ProviderAdapter {
    static capabilities(config) {
      return {
        effort: config.effort === true,
        tools: config.tools === true,
        sessionContinuity: config.sessionContinuity ?? false,
        budgetPatch: false,
      };
    }
  }
  const configured = new ConfiguredAdapter({name: 'configured', effort: true, tools: true, sessionContinuity: 'file'});
  assert.deepEqual(configured.capabilities, {
    effort: true,
    tools: true,
    sessionContinuity: 'file',
    budgetPatch: false,
  });
  assert.deepEqual(new ConfiguredAdapter({name: 'plain'}).capabilities, {
    effort: false,
    tools: false,
    sessionContinuity: false,
    budgetPatch: false,
  });
});

test('ProviderAdapter defaults fail loudly on run and release quietly on validate and close', async () => {
  class SubAdapter extends ProviderAdapter {}
  const adapter = new SubAdapter({name: 'sub'});
  await assert.rejects(adapter.run({}), /must be implemented by subclass/);
  assert.equal(adapter.validate(), undefined);
  assert.equal(await adapter.close(), undefined);
});
