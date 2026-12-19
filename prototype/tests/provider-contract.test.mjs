// Provider seam contract. Both adapters answer the same run -> events ->
// result shape, capabilities replace provider-type branches, the DSH adapter
// owns its task patch, and openai-chat's tool loop runs on an injected
// transport instead of a loopback server.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DshSdkAdapter} from '../../src/providers/adapters/dsh-sdk.mjs';
import {OpenAIChatAdapter} from '../../src/providers/adapters/openai-chat.mjs';
import {
  capabilitiesFor,
  prepareTask,
  resolveProvider,
  validateProviderConfig,
} from '../../src/providers/registry.mjs';
import {RoundSpecBuilder} from '../../src/providers/round-spec.mjs';
import {RuntimeSettlement} from '../../src/runtime/settlement.mjs';
import {EFFORTS} from '../../src/tasks/effort.mjs';
import {TaskRework} from '../../src/tasks/rework.mjs';
import {eventMessage, validateMessage} from '../../src/runtime/protocol.mjs';

const ROUND = 'round-01234567-89ab-cdef-0123-456789abcdef';

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'waxwing-provider-'));
}

function taskFor(dir, extra = {}) {
  return {
    sessionId: 'session-1',
    workspace: dir,
    home: dir,
    patch: path.join(dir, 'runtime.patch.json'),
    model: 'test-model',
    ...extra,
  };
}

function assertProtocolEvents(events) {
  assert.ok(events.length > 0, 'the adapter emits at least one event');
  for (const event of events) {
    assert.equal(typeof event.type, 'string');
    const checked = validateMessage({...eventMessage(event), roundId: ROUND});
    assert.equal(checked.ok, true, `${event.type}: ${checked.reason}`);
  }
}

/** A harness lookalike: one session per adapter, scripted notifications. */
function fakeHarness({reason = 'completed', notifications = []} = {}) {
  const calls = {starts: 0, runs: [], closes: 0};
  return {
    calls,
    async start() {
      calls.starts += 1;
    },
    async run(prompt, options) {
      calls.runs.push({prompt, sessionId: options.sessionId});
      for (const notification of notifications) options.onNotification?.(notification);
      return {
        finalResponse: 'done',
        events: [{type: 'turn/end', data: {reason: {kind: reason}}}],
      };
    },
    async close() {
      calls.closes += 1;
    },
  };
}

function reply(message, finishReason = 'stop', usage = {prompt_tokens: 10, completion_tokens: 2, total_tokens: 12}) {
  return {
    status: 200,
    raw: null,
    json: {
      id: 'resp-1',
      model: 'test-model',
      created: 1,
      choices: [{message, finish_reason: finishReason}],
      usage,
    },
  };
}

function scriptedTransport(responses) {
  const calls = [];
  return {
    calls,
    async transport(url, body, apiKey) {
      calls.push({url, body, apiKey});
      const next = responses[calls.length - 1];
      if (next instanceof Error) throw next;
      return next;
    },
  };
}

function roundSpec(extra = {}) {
  return {
    prompt: 'work',
    maxTokens: 128,
    effort: null,
    tools: null,
    budgetFile: null,
    conversationFile: null,
    ...extra,
  };
}

test('both adapters produce the same result shape and protocol-valid events', async () => {
  const dshDir = tempDir();
  const harness = fakeHarness({notifications: [{method: 'session.event', params: {event: {type: 'assistant/message'}}}]});
  const dsh = new DshSdkAdapter({name: 'dsh-sdk', type: 'dsh-sdk'}, {createHarness: async () => harness});
  const dshEvents = [];
  const dshResult = await dsh.run({
    round: roundSpec({budgetFile: path.join(dshDir, 'budget.json')}),
    task: taskFor(dshDir),
    onEvent: event => dshEvents.push(event),
  });
  assert.equal(dshResult.text, 'done');
  assert.equal(dshResult.finishReason, 'completed');
  assertProtocolEvents(dshEvents);
  assert.equal(dshEvents[0].type, 'provider/usage');
  assert.equal(dshEvents[0].data.usage, null);

  const {transport} = scriptedTransport([reply({content: 'done'})]);
  const openai = new OpenAIChatAdapter(
    {name: 'test', type: 'openai-chat', baseUrl: 'https://example.invalid/v1', apiKey: 'key', model: 'test-model'},
    {transport},
  );
  const openaiEvents = [];
  const openaiResult = await openai.run({
    round: roundSpec({tools: []}),
    onEvent: event => openaiEvents.push(event),
  });
  assert.equal(openaiResult.text, 'done');
  assert.equal(openaiResult.finishReason, 'completed');
  assertProtocolEvents(openaiEvents);
});

test('capabilities drive round specs, rework, and fallback without provider-name branches', () => {
  const processProvider = {name: 'custom-process', type: 'dsh-sdk', model: 'model-a'};
  const plainChat = {name: 'custom-plain', type: 'openai-chat', model: 'model-b'};
  const reasoningChat = {
    name: 'custom-reasoning',
    type: 'openai-chat',
    model: 'model-c',
    supportsReasoning: true,
    supportsTools: true,
  };
  const dsh = capabilitiesFor(processProvider);
  assert.deepEqual(dsh, {
    effort: false,
    tools: false,
    sessionContinuity: 'process',
    budgetPatch: true,
  });
  assert.equal(Object.isFrozen(dsh), true);
  assert.deepEqual(capabilitiesFor(plainChat), {
    effort: false,
    tools: false,
    sessionContinuity: 'file',
    budgetPatch: false,
  });
  assert.deepEqual(capabilitiesFor(reasoningChat), {
    effort: true,
    tools: true,
    sessionContinuity: 'file',
    budgetPatch: false,
  });

  const tools = [{name: 'read_file', input_schema: {type: 'object', properties: {}}}];
  const builder = new RoundSpecBuilder({
    capabilities: capabilitiesFor,
    maxTokens: 256,
    defaultEffort: 'high',
    tools: () => tools,
  });
  const taskDirectory = path.join(tempDir(), 'runs', 'task-0123456789ab');
  const processRound = builder.forTask(
    {provider: processProvider, maxTokens: 512, effort: 'high'},
    {prompt: 'work', taskDirectory},
  );
  assert.equal(Object.isFrozen(processRound), true);
  assert.deepEqual({...processRound}, {
    prompt: 'work',
    maxTokens: 512,
    effort: null,
    tools: null,
    budgetFile: path.join(taskDirectory, 'budget.json'),
    conversationFile: null,
  });
  const chatRound = builder.forTask(
    {provider: reasoningChat, maxTokens: 512, effort: 'max'},
    {prompt: 'work', taskDirectory},
  );
  assert.deepEqual({...chatRound}, {
    prompt: 'work',
    maxTokens: 512,
    effort: 'max',
    tools,
    budgetFile: null,
    conversationFile: path.join(taskDirectory, 'conversation.jsonl'),
  });

  assert.deepEqual(EFFORTS, ['high', 'max']);
  assert.throws(
    () => builder.resolveEffort(processProvider, {requested: 'high'}),
    error => error.code === 'EFFORT_NOT_SUPPORTED',
  );
  assert.throws(
    () => builder.resolveEffort(reasoningChat, {requested: 'low'}),
    error => error.code === 'INVALID_EFFORT',
  );
  assert.throws(
    () => builder.resolveEffort(reasoningChat, {inherited: 'medium'}),
    error => error.code === 'INVALID_EFFORT',
  );

  const task = {
    id: 'task-0123456789ab',
    status: 'awaiting_review',
    sessionId: 'session-1',
    workspace: taskDirectory,
    rounds: [{number: 1, roundId: 'round-1', prompt: 'work', maxTokens: 512, effort: 'max'}],
    maxTokens: 512,
    effort: 'max',
  };
  const rework = (provider, facts) => new TaskRework({
    usage: {reworkInputs: () => ({inputs: {}})},
    rounds: builder,
    maxRounds: 3,
    runtimeFacts: () => facts,
  });
  assert.match(
    rework(processProvider, {live: false}).baseRefusal({...task, provider: processProvider}),
    /Original runtime is gone/,
  );
  assert.equal(
    rework(reasoningChat, {live: false}).baseRefusal({...task, provider: reasoningChat}),
    null,
  );
  assert.throws(
    () => rework(processProvider, {live: true}).decide(
      {...task, provider: processProvider},
      {prompt: 'next', effort: 'max'},
    ),
    error => error.code === 'EFFORT_NOT_SUPPORTED',
  );

  const message = {
    kind: 'error',
    roundId: 'round-1',
    error: 'primary failed',
    finishReason: 'error',
  };
  const dshFallback = new RuntimeSettlement({
    now: () => '2026-10-29T00:00:00.000Z',
    rounds: builder,
    fallbackProvider: name => ({name, type: 'dsh-sdk', model: 'fallback-model'}),
  });
  const toProcess = dshFallback.firstRoundFailure(
    {...task, status: 'failed', provider: reasoningChat},
    message,
    'process-fallback',
  );
  assert.equal(toProcess.fallback.effort, null);
  assert.equal(toProcess.task.provider.type, 'dsh-sdk');

  const chatFallback = new RuntimeSettlement({
    now: () => '2026-10-29T00:00:00.000Z',
    rounds: builder,
    fallbackProvider: name => ({
      name,
      type: 'openai-chat',
      model: 'fallback-model',
      supportsReasoning: true,
    }),
  });
  const toChat = chatFallback.firstRoundFailure(
    {...task, status: 'failed', provider: processProvider},
    message,
    'chat-fallback',
  );
  assert.equal(toChat.fallback.effort, 'max');
  assert.equal(toChat.task.provider.type, 'openai-chat');
});

test('the DSH adapter keeps one harness across rounds and announces one start', async () => {
  const dir = tempDir();
  const harness = fakeHarness();
  let built = 0;
  const adapter = new DshSdkAdapter({name: 'dsh-sdk', type: 'dsh-sdk'}, {
    createHarness: async () => {
      built += 1;
      return harness;
    },
  });
  let starts = 0;
  const run = () => adapter.run({
    round: roundSpec({maxTokens: 64, budgetFile: path.join(dir, 'budget.json')}),
    task: taskFor(dir),
    onStart: () => { starts += 1; },
  });

  await run();
  await run();
  assert.equal(built, 1, 'the harness is built once');
  assert.equal(starts, 1, 'only the first round starts a session');
  assert.deepEqual(harness.calls.runs.map(entry => entry.sessionId), ['session-1', 'session-1']);
  assert.equal(fs.readFileSync(path.join(dir, 'budget.json'), 'utf8').length > 0, true);

  await adapter.close();
  assert.equal(harness.calls.closes, 1);
});

test('openai-chat runs its tool loop on the injected transport', async () => {
  const scripted = scriptedTransport([
    reply({
      content: null,
      tool_calls: [{id: 'call-1', type: 'function', function: {name: 'read_file', arguments: '{"path":"x"}'}}],
    }, 'tool_calls'),
    reply({content: 'finished'}),
  ]);
  const calls = [];
  const adapter = new OpenAIChatAdapter(
    {name: 'test', type: 'openai-chat', baseUrl: 'https://example.invalid/v1', apiKey: 'key', model: 'test-model'},
    {transport: scripted.transport},
  );
  const result = await adapter.run({
    round: roundSpec({
      tools: [{name: 'read_file', input_schema: {type: 'object', properties: {}}}],
      maxTokens: 16,
    }),
    onToolCall: async (name, args) => {
      calls.push({name, args});
      return {content: 'tool result'};
    },
  });

  assert.equal(result.text, 'finished');
  assert.deepEqual(calls, [{name: 'read_file', args: {path: 'x'}}]);
  assert.equal(scripted.calls.length, 2);
  const second = scripted.calls[1].body.messages;
  assert.ok(second.some(message => message.role === 'tool' && message.content === 'tool result'));
});

test('openai-chat reports upstream errors and interrupted streams through events', async () => {
  const failed = new OpenAIChatAdapter(
    {name: 'test', type: 'openai-chat', baseUrl: 'https://example.invalid/v1', apiKey: 'key', model: 'test-model'},
    {transport: scriptedTransport([{status: 500, raw: 'boom', json: null}]).transport},
  );
  const failedEvents = [];
  await assert.rejects(
    failed.run({round: roundSpec({tools: [], maxTokens: 16}), onEvent: event => failedEvents.push(event)}),
    error => {
      assert.equal(error.code, 'PROVIDER_HTTP_ERROR');
      assert.equal(error.status, 500);
      return true;
    },
  );
  assert.ok(failedEvents.some(event => event.type === 'provider/request-failed'));

  const interruptedError = Object.assign(new Error('Invalid streaming response: socket closed'), {
    code: 'ECONNRESET',
  });
  const interrupted = new OpenAIChatAdapter(
    {name: 'test', type: 'openai-chat', baseUrl: 'https://example.invalid/v1', apiKey: 'key', model: 'test-model'},
    {transport: scriptedTransport([interruptedError]).transport},
  );
  const interruptedEvents = [];
  await assert.rejects(
    interrupted.run({round: roundSpec({tools: [], maxTokens: 16}),
      onEvent: event => interruptedEvents.push(event)}),
    error => error.code === 'ECONNRESET',
  );
  assert.ok(interruptedEvents.some(event => event.type === 'provider/request-failed'));
});

test('the registry resolves built-in providers before provider files', () => {
  assert.deepEqual(resolveProvider('unused-dir', 'dsh', {model: 'm'}), {name: 'dsh-sdk', type: 'dsh-sdk', model: 'm'});
  assert.deepEqual(resolveProvider('unused-dir', 'dsh-sdk', {model: 'm'}), {name: 'dsh-sdk', type: 'dsh-sdk', model: 'm'});
  assert.throws(
    () => resolveProvider('unused-dir', 'missing'),
    error => error.code === 'PROVIDER_NOT_FOUND',
  );
  assert.throws(
    () => validateProviderConfig({name: 'x', type: 'unknown'}),
    error => error.code === 'INVALID_PROVIDER_CONFIG',
  );
});

test('prepareTask writes the DSH runtime patch and nothing for openai-chat', () => {
  const dir = tempDir();
  const task = {patch: path.join(dir, 'runtime.patch.json')};
  prepareTask({name: 'dsh-sdk', type: 'dsh-sdk'}, task, {
    directory: dir,
    credentialsFile: path.join(dir, 'credentials.json'),
  });
  const patch = JSON.parse(fs.readFileSync(task.patch, 'utf8'));
  const inserted = patch.flatMap(row => row.insert ?? []).find(entry => entry.id === 'task-budget');
  assert.ok(inserted, 'the budget plugin must be inserted, not overridden');
  assert.match(inserted.name, /budget-plugin\.mjs$/);

  const other = {patch: path.join(dir, 'other.patch.json')};
  assert.equal(prepareTask({name: 'chat', type: 'openai-chat'}, other, {
    directory: dir,
    credentialsFile: path.join(dir, 'credentials.json'),
  }), null);
  assert.equal(fs.existsSync(other.patch), false);
});
