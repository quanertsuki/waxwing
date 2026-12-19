// Direct contract tests for the usage metrics module: pricing, the incremental
// event index, and the query projections the manager consumes.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import './isolate.mjs';
import {metricsForTask, listSummaryOf, usageViewFor} from '../../src/usage/metrics.mjs';
import {stepStartEvent, usageEvent, PROVIDER_EVENTS} from '../../src/providers/adapters/base.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BASE = path.join(HERE, '.tmp', `usage-metrics-${process.pid}`);
fs.rmSync(BASE, {recursive: true, force: true});
fs.mkdirSync(BASE, {recursive: true});

// 2026-10-20 is a Tuesday in Asia/Shanghai. Convert Beijing wall time to epoch
// without relying on the host timezone.
const beijing = (hour, minute = 0, second = 0, day = 20) => Date.UTC(2026, 9, day, hour - 8, minute, second);
const iso = ms => new Date(ms).toISOString();
const tokens = (inputTokens = 0, cacheReadTokens = 0, cacheWriteTokens = 0, outputTokens = 0) => ({
  inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens,
  totalTokens: inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens,
});

function pricing(overrides = {}) {
  return {
    currency: 'CNY',
    unit: 'per_million_tokens',
    effectiveAt: '2026-10-01',
    source: 'global-test',
    peakRule: {
      timezone: 'Asia/Shanghai',
      weekdays: [1, 2, 3, 4, 5],
      windows: [['09:00', '12:00']],
      holidayCalendarModeled: false,
    },
    models: {
      'deepseek-flash': {
        aliases: ['flash'],
        peak: {cacheHit: 1, cacheMiss: 2, output: 3},
        offPeak: {cacheHit: 0.5, cacheMiss: 1, output: 1.5},
      },
    },
    ...overrides,
  };
}

const globalPricingFile = path.join(BASE, 'pricing.json');
fs.writeFileSync(globalPricingFile, JSON.stringify(pricing()));
const providersDir = path.join(BASE, 'providers');
fs.mkdirSync(path.join(providersDir, 'acme'), {recursive: true});
fs.writeFileSync(path.join(providersDir, 'acme', 'pricing.json'), JSON.stringify(pricing({
  source: 'acme-test',
  models: {
    'deepseek-flash': {
      aliases: ['flash'],
      peak: {cacheHit: 4, cacheMiss: 8, output: 16},
      offPeak: {cacheHit: 2, cacheMiss: 4, output: 8},
    },
  },
})));
fs.mkdirSync(path.join(providersDir, 'other'), {recursive: true});
fs.writeFileSync(path.join(providersDir, 'other', 'pricing.json'), JSON.stringify(pricing({
  source: 'other-test',
  models: {
    'other-model': {
      peak: {cacheHit: 99, cacheMiss: 99, output: 99},
      offPeak: {cacheHit: 99, cacheMiss: 99, output: 99},
    },
  },
})));
fs.mkdirSync(path.join(providersDir, 'broken'), {recursive: true});
fs.writeFileSync(path.join(providersDir, 'broken', 'pricing.json'), '{not json');

function envelope(time, event) {
  return {
    at: iso(time),
    kind: 'event',
    notification: {method: 'session.event', params: {sessionId: 'session-metrics', event}},
  };
}
const roundStarted = (number, time) => ({at: iso(time), kind: 'round_started', number, maxTokens: 4096});
const roundFinished = (time, status = 'awaiting_review') => ({at: iso(time), kind: 'round_finished', status});
const stepStart = (time, turn = 1, step = 1) => {
  const event = stepStartEvent({time, turn, step});
  return envelope(time, event);
};
const assistant = (time, {id, provider = 'acme-official', model = 'flash', turn = 1, step = 1, usage}) => {
  const event = usageEvent({time, id, provider, model, turn, step, usage});
  return envelope(time, event);
};
const writeEvents = (dir, events) => {
  fs.writeFileSync(path.join(dir, 'events.jsonl'), events.map(entry => typeof entry === 'string' ? entry : JSON.stringify(entry)).join('\n') + (events.length ? '\n' : ''));
};

let counter = 0;
function newTaskDir(events, {rounds = [], model = 'deepseek-flash', provider = {name: 'acme'}} = {}) {
  const id = `task-${(++counter).toString(16).padStart(12, '0')}`;
  const dir = path.join(BASE, id);
  fs.mkdirSync(dir, {recursive: true});
  writeEvents(dir, events);
  return {
    task: {id, model, provider, rounds},
    dir,
    eventsFile: path.join(dir, 'events.jsonl'),
    indexFile: path.join(dir, 'usage-index.json'),
  };
}

const t0 = beijing(10, 0, 0);
const t1 = t0 + 1000;
const t2 = beijing(10, 0, 30);

test('metrics pairs step-start with usage, prices the peak window, and exposes rounds and lists', () => {
  const {task, dir} = newTaskDir([
    roundStarted(1, t0),
    stepStart(t1),
    assistant(t1 + 250, {id: 'resp-1', usage: tokens(1000, 500, 0, 200)}),
    roundFinished(t2),
  ], {rounds: [{number: 1, startedAt: iso(t0), finishedAt: iso(t2)}]});

  const metrics = metricsForTask(task, dir, {pricingFile: globalPricingFile, providersDir});
  assert.equal(metrics.available, true);
  const usage = metrics.statusUsage;
  assert.equal(usage.requests, 1);
  assert.equal(usage.requestsWithoutUsage, 0);
  assert.equal(usage.inputTokens, 1000);
  assert.equal(usage.cacheReadTokens, 500);
  assert.equal(usage.cacheWriteTokens, 0);
  assert.equal(usage.outputTokens, 200);
  assert.equal(usage.totalTokens, 1700);
  assert.equal(usage.estimatedCostCny, 0.0132, 'provider pricing file wins over the global fallback');
  assert.equal(usage.usageComplete, true);
  assert.equal(usage.costComplete, true);
  assert.equal(usage.pricing.source, 'acme-test');
  assert.equal(usage.pricing.model, 'deepseek-flash');
  assert.deepEqual(usage.warnings, []);

  assert.equal(metrics.usageRounds.length, 1);
  const round = metrics.usageRounds[0];
  assert.equal(round.number, 1);
  assert.equal(round.requests, 1);
  assert.equal(round.outputTokens, 200);
  assert.equal(round.elapsedMs, 30000);
  assert.equal(round.costComplete, true);

  const computed = metrics.computed;
  assert.equal(computed.requests.length, 1);
  assert.equal(computed.requests[0].latencyMs, 250);
  assert.equal(computed.requests[0].priceTier, 'peak');
  assert.equal(computed.requests[0].model, 'flash');
  assert.equal(computed.requests[0].modelAssumed, false);

  assert.deepEqual(listSummaryOf(usage), {
    available: true,
    requests: 1,
    outputTokens: 200,
    estimatedCostCny: 0.0132,
    costComplete: true,
  });

  const view = usageViewFor(task, computed);
  assert.equal(view.id, task.id);
  assert.equal(view.model, 'deepseek-flash');
  assert.equal(view.pricing.source, 'acme-test');
  assert.deepEqual(view.pricing.models['deepseek-flash'].aliases, ['flash']);
  assert.equal(view.pricing.holidayCalendarModeled, false);
  assert.equal(view.totals.requests, 1);
  assert.equal('pricing' in view.totals, false);
  assert.equal(view.requests.length, 1);
  assert.equal(view.requests[0].totalTokens, 1700);
  assert.equal(view.requests[0].estimatedCostCny, 0.0132);
  assert.equal('priced' in view.requests[0], false);
  assert.equal(view.rounds.length, 1);
  assert.equal(view.rounds[0].startedAt, iso(t0));
  assert.equal(view.scan.rebuilt, true);
  assert.equal(view.scan.eventsBytes, fs.statSync(path.join(dir, 'events.jsonl')).size);
});

test('metrics falls back to global pricing when the provider file does not know the model or is absent', () => {
  const {task, dir} = newTaskDir([
    roundStarted(1, t0),
    stepStart(t1),
    assistant(t1 + 10, {id: 'resp-1', model: 'deepseek-flash', usage: tokens(1000, 500, 0, 200)}),
    roundFinished(t2),
  ], {provider: {name: 'other'}});
  const globalOnly = metricsForTask(task, dir, {pricingFile: globalPricingFile, providersDir});
  assert.equal(globalOnly.statusUsage.estimatedCostCny, 0.0031);
  assert.equal(globalOnly.statusUsage.pricing.source, 'global-test');

  const brokenProvider = metricsForTask({...task, provider: {name: 'broken'}}, dir, {pricingFile: globalPricingFile, providersDir});
  assert.equal(brokenProvider.statusUsage.estimatedCostCny, 0.0031);
  assert.equal(brokenProvider.statusUsage.pricing.source, 'global-test');

  const {task: omittedTask, dir: omittedDir} = newTaskDir([
    roundStarted(1, t0),
    stepStart(t1),
    assistant(t1 + 10, {id: 'resp-2', model: 'unknown-model', usage: tokens(10, 0, 0, 5)}),
    roundFinished(t2),
  ], {provider: {name: 'acme'}});
  const unpriced = metricsForTask(omittedTask, omittedDir, {pricingFile: globalPricingFile, providersDir});
  assert.equal(unpriced.statusUsage.requests, 1);
  assert.equal(unpriced.statusUsage.estimatedCostCny, null);
  assert.equal(unpriced.statusUsage.unpricedRequests, 1);
  assert.equal(unpriced.statusUsage.costComplete, false);
  assert.equal(unpriced.statusUsage.usageComplete, true);
  assert.ok(unpriced.statusUsage.warnings.some(text => text.includes('could not be priced')));

  const noProviderFile = metricsForTask({...task, provider: {name: 'absent'}}, dir, {pricingFile: globalPricingFile, providersDir});
  assert.equal(noProviderFile.statusUsage.estimatedCostCny, 0.0031);

  const {task: plainTask, dir: plainDir} = newTaskDir([
    roundStarted(1, t0),
    assistant(t1 + 10, {id: 'resp-3', model: null, provider: null, usage: tokens(1000, 0, 0, 0)}),
  ], {model: null, provider: null});
  const noModel = metricsForTask(plainTask, plainDir, {pricingFile: globalPricingFile, providersDir});
  assert.equal(noModel.computed.requests[0].model, null);
  assert.equal(noModel.computed.requests[0].modelAssumed, false);
  assert.equal(noModel.computed.requests[0].priced, false);
});

test('metrics projects a task round with an assumed model when the event has none', () => {
  const {task, dir} = newTaskDir([
    roundStarted(1, t0),
    stepStart(t1),
    assistant(t1 + 5, {id: 'resp-1', model: null, usage: tokens(1000, 0, 0, 0)}),
    roundFinished(t2),
  ]);
  const metrics = metricsForTask(task, dir, {pricingFile: globalPricingFile, providersDir});
  const request = metrics.computed.requests[0];
  assert.equal(request.model, 'deepseek-flash');
  assert.equal(request.modelAssumed, true);
  assert.equal(request.priced, true);
  assert.equal(request.estimatedCostCny, 0.008);
  const view = usageViewFor(task, metrics.computed);
  assert.equal(view.requests[0].modelAssumed, true);
});

test('metrics records missing usage, cache-write requests, parse errors, duplicate ids, and total mismatches', () => {
  const badUsage = {inputTokens: 10, cacheWriteTokens: 5, outputTokens: 0, totalTokens: 99};
  const events = [
    roundStarted(1, t0),
    stepStart(t1),
    assistant(t1 + 10, {id: 'resp-missing', usage: null}),
    stepStart(t1 + 100),
    assistant(t1 + 120, {id: 'resp-cache-write', usage: badUsage}),
    'not json',
    assistant(t1 + 130, {id: 'resp-duplicate', usage: tokens(10, 0, 0, 1)}),
    assistant(t1 + 140, {id: 'resp-duplicate', usage: tokens(20, 0, 0, 2)}),
    roundFinished(t2),
  ];
  const {task, dir} = newTaskDir(events, {model: 'deepseek-flash'});
  const metrics = metricsForTask(task, dir, {pricingFile: globalPricingFile, providersDir});
  const usage = metrics.statusUsage;
  assert.equal(usage.requests, 2);
  assert.equal(usage.requestsWithoutUsage, 1);
  assert.equal(usage.missingUsageRequests, 1);
  assert.equal(usage.unidentifiedResponses, 0);
  assert.equal(usage.parseErrors, 1);
  assert.equal(usage.duplicates, 1);
  assert.equal(usage.totalMismatch, 1);
  assert.equal(usage.usageComplete, false);
  assert.equal(usage.costComplete, false);
  assert.equal(usage.inputTokens, 30);
  assert.equal(usage.cacheWriteTokens, 5);
  assert.equal(usage.outputTokens, 2);
  assert.equal(usage.estimatedCostCny, 0.000192, 'only the priced duplicate contributes');
  assert.equal(usage.unpricedRequests, 1);
  assert.ok(usage.warnings.some(text => text.includes('could not be parsed')));
  assert.ok(usage.warnings.some(text => text.includes('no usage record')));
  assert.ok(usage.warnings.some(text => text.includes('mismatched totalTokens')));
  assert.ok(usage.warnings.some(text => text.includes('cache-write')));
  assert.equal(metrics.computed.missingUsage.length, 1);
  assert.equal(metrics.computed.missingUsage[0].id, 'resp-missing');
  assert.equal(metrics.computed.requests[0].id, 'resp-cache-write');
  assert.equal(metrics.computed.requests[1].id, 'resp-duplicate', 'duplicate keeps the latest record in ordering');
  assert.deepEqual(metrics.computed.requests[1].inputTokens, 20);
  assert.equal(metrics.computed.requests[0].latencyMs, 20);
  assert.equal(metrics.computed.requests[1].latencyMs, null, 'the duplicate has no fresh step-start to pair with');
});

test('metrics attributes events before round_started to an unassigned round and infers event-only rounds', () => {
  const orphanTime = t0 - 5000;
  const {task, dir} = newTaskDir([
    assistant(orphanTime, {id: 'resp-orphan', model: 'flash', usage: tokens(100, 0, 0, 10)}),
    roundStarted(1, t0),
    stepStart(t1),
    assistant(t1 + 30, {id: 'resp-1', usage: tokens(200, 0, 0, 20)}),
    roundFinished(t1 + 80),
    roundStarted(2, t2),
    assistant(t2 + 10, {id: 'resp-2', usage: tokens(300, 0, 0, 30)}),
    roundFinished(t2 + 60),
  ]);
  const metrics = metricsForTask(task, dir, {pricingFile: globalPricingFile, providersDir});
  const rounds = metrics.computed.fullRounds;
  assert.equal(rounds.length, 3);
  assert.equal(rounds[0].number, null);
  assert.equal(rounds[0].unassigned, true);
  assert.equal(rounds[0].requests, 1);
  assert.equal(rounds[1].number, 1);
  assert.equal(rounds[1].fromEventsOnly, true);
  assert.equal(rounds[1].startedAt, iso(t0));
  assert.equal(rounds[1].finishedAt, iso(t1 + 80));
  assert.equal(rounds[1].elapsedMs, 1080);
  assert.equal(rounds[2].number, 2);
  assert.equal(rounds[2].requests, 1);
  assert.equal(rounds[2].fromEventsOnly, true);
  assert.equal(rounds[0].fromEventsOnly, undefined);
  assert.equal('fromEventsOnly' in metrics.usageRounds[1], true);
  assert.equal('unassigned' in metrics.usageRounds[0], true);
});

test('metrics incrementally indexes appended events and rebuilds after a rewrite or truncation', () => {
  const first = [
    roundStarted(1, t0),
    stepStart(t1),
    assistant(t1 + 10, {id: 'resp-1', usage: tokens(100, 0, 0, 10)}),
  ];
  const {task, dir, eventsFile, indexFile} = newTaskDir(first);
  const initial = metricsForTask(task, dir, {pricingFile: globalPricingFile, providersDir});
  assert.equal(initial.computed.scan.rebuilt, true);
  assert.equal(initial.computed.scan.bytesRead, initial.computed.scan.eventsBytes);
  assert.ok(fs.existsSync(indexFile));
  const indexBefore = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
  assert.equal(indexBefore.eventsBytes, initial.computed.scan.indexedBytes);
  assert.equal(indexBefore.responses.length, 1);

  const appended = [
    stepStart(t1 + 100),
    assistant(t1 + 130, {id: 'resp-2', usage: tokens(200, 0, 0, 20)}),
    roundFinished(t2),
  ];
  const appendText = appended.map(entry => JSON.stringify(entry)).join('\n') + '\n';
  fs.appendFileSync(eventsFile, appendText);
  const incremental = metricsForTask(task, dir, {pricingFile: globalPricingFile, providersDir});
  assert.equal(incremental.computed.scan.rebuilt, false);
  assert.equal(incremental.computed.scan.bytesRead, Buffer.byteLength(appendText));
  assert.equal(incremental.computed.requests.length, 2);
  assert.equal(incremental.statusUsage.inputTokens, 300);
  assert.equal(incremental.computed.requests[1].latencyMs, 30);

  // A partial trailing line stays unindexed until its newline arrives.
  const partial = JSON.stringify(stepStart(t2 + 100));
  fs.appendFileSync(eventsFile, partial);
  const waiting = metricsForTask(task, dir, {pricingFile: globalPricingFile, providersDir});
  assert.equal(waiting.computed.scan.pendingBytes, Buffer.byteLength(partial));
  assert.equal(waiting.computed.scan.indexedBytes, fs.statSync(eventsFile).size - Buffer.byteLength(partial));
  fs.appendFileSync(eventsFile, '\n');
  const completed = metricsForTask(task, dir, {pricingFile: globalPricingFile, providersDir});
  assert.equal(completed.computed.scan.pendingBytes, 0);
  assert.equal(completed.computed.scan.rebuilt, false);

  // Rewriting the file from the beginning invalidates the fingerprint.
  const rewritten = [
    roundStarted(1, t0),
    stepStart(t1),
    assistant(t1 + 10, {id: 'resp-new', usage: tokens(400, 0, 0, 40)}),
    roundFinished(t2),
  ];
  writeEvents(dir, rewritten);
  const rebuilt = metricsForTask(task, dir, {pricingFile: globalPricingFile, providersDir});
  assert.equal(rebuilt.computed.scan.rebuilt, true);
  assert.equal(rebuilt.statusUsage.inputTokens, 400);
  assert.equal(rebuilt.computed.requests.length, 1);
  assert.equal(rebuilt.computed.requests[0].id, 'resp-new');

  // Truncation to an empty log also rebuilds.
  fs.truncateSync(eventsFile, 0);
  const empty = metricsForTask(task, dir, {pricingFile: globalPricingFile, providersDir});
  assert.equal(empty.computed.scan.rebuilt, true);
  assert.equal(empty.statusUsage.requests, 0);
  assert.equal(empty.statusUsage.estimatedCostCny, 0);
  assert.equal(empty.statusUsage.usageComplete, true);
  assert.equal(empty.statusUsage.costComplete, true);

  // A damaged index file is ignored and rebuilt.
  fs.writeFileSync(indexFile, '{broken');
  writeEvents(dir, rewritten);
  const recovered = metricsForTask(task, dir, {pricingFile: globalPricingFile, providersDir});
  assert.equal(recovered.computed.scan.rebuilt, true);
  assert.equal(recovered.statusUsage.requests, 1);
});

test('metrics without persistence leaves no index file and rejects invalid sources', () => {
  const {task, dir, indexFile} = newTaskDir([
    roundStarted(1, t0),
    stepStart(t1),
    assistant(t1 + 10, {id: 'resp-1', usage: tokens(100, 0, 0, 10)}),
  ]);
  const unpersisted = metricsForTask(task, dir, {pricingFile: globalPricingFile, providersDir, persist: false});
  assert.equal(unpersisted.computed.scan.rebuilt, true);
  assert.equal(fs.existsSync(indexFile), false);

  assert.throws(() => metricsForTask(task, dir, {providersDir}), /pricingFile is required/);

  const missingPricing = metricsForTask(
    {...task, provider: {name: 'no-pricing-file'}},
    dir,
    {pricingFile: path.join(BASE, 'missing-pricing.json'), providersDir},
  );
  assert.equal(missingPricing.statusUsage.pricing, null);
  assert.equal(missingPricing.statusUsage.estimatedCostCny, null);
  assert.equal(missingPricing.computed.pricingState.ok, false);
  assert.ok(missingPricing.statusUsage.warnings.some(text => text.includes('estimated cost is unavailable')));

  const directoryEvents = newTaskDir([]);
  fs.rmSync(path.join(directoryEvents.dir, 'events.jsonl'));
  fs.mkdirSync(path.join(directoryEvents.dir, 'events.jsonl'));
  assert.throws(
    () => metricsForTask(directoryEvents.task, directoryEvents.dir, {pricingFile: globalPricingFile, providersDir}),
    /events\.jsonl is not a regular file/,
  );

  assert.throws(() => usageViewFor(task, null), /computed usage is required/);
});

test('listSummaryOf carries warnings only when present and metrics handles an empty task directory', () => {
  const {task, dir} = newTaskDir([]);
  const metrics = metricsForTask(task, dir, {pricingFile: globalPricingFile, providersDir});
  assert.equal(metrics.statusUsage.requests, 0);
  assert.equal(metrics.statusUsage.estimatedCostCny, 0);
  assert.deepEqual(listSummaryOf(metrics.statusUsage), {
    available: true,
    requests: 0,
    outputTokens: 0,
    estimatedCostCny: 0,
    costComplete: true,
  });
  const withWarning = listSummaryOf({...metrics.statusUsage, warnings: ['kept']});
  assert.deepEqual(withWarning.warnings, ['kept']);
  const explicit = listSummaryOf(metrics.statusUsage, ['override']);
  assert.deepEqual(explicit.warnings, ['override']);
  const view = usageViewFor(task, metrics.computed);
  assert.equal(view.scan.eventsBytes, 0);
  assert.equal(view.pricing.models['deepseek-flash'].peak.cacheMiss, 8);
  assert.equal(PROVIDER_EVENTS.usage, 'provider/usage');
});
