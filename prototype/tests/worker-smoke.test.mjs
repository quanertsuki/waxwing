// Real Worker process smoke tests: openai-chat streaming tool calls reach the
// real tool executor, and the manager -> Worker -> DSH adapter -> budget file
// -> task-budget plugin chain runs through real child processes and files.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {fork} from 'node:child_process';
import {fileURLToPath} from 'node:url';
// Isolation MUST be imported before any module that reads runtime context.
import {REAL_ROOT, TEST_LOCAL_CONFIG, TEST_PROVIDERS, TEST_ROOT} from './isolate.mjs';
import {createRuntimeContext, PROTOTYPE_DIR, runtimeContext} from '../../src/config/context.mjs';
import {createManager} from '../../src/manager.mjs';
import {buildMinimalTools} from '../../src/worker/tools.mjs';
import {conversationFileFor, readConversation} from '../../src/providers/conversation.mjs';
import {createRoundId, runMessage} from '../../src/runtime/protocol.mjs';
import {readRoundBudget} from '../../src/tasks/budget.mjs';

const ROOT = runtimeContext().root;
const samePath = (a, b) => {
  const left = path.resolve(a), right = path.resolve(b);
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
};
if (samePath(ROOT, REAL_ROOT)) throw new Error(`worker smoke tests refused live root ${ROOT}`);
if (!samePath(ROOT, TEST_ROOT)) throw new Error(`worker smoke tests refused non-isolated root ${ROOT}`);

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const WORKER = path.join(REPO, 'src', 'worker.mjs');
const FIXTURE_DSH = path.join(HERE, 'fixtures', 'dsh-sdk');
const BASE = path.join(HERE, '.tmp', `worker-smoke-${process.pid}`);
fs.rmSync(BASE, {recursive: true, force: true});
fs.mkdirSync(BASE, {recursive: true});

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function spawnWorker(t, env = {}) {
  let worker;
  try {
    worker = fork(WORKER, [], {
      cwd: REPO,
      env: {...process.env, ...env},
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
  } catch (error) {
    if (error.code === 'EPERM') { t.skip('process spawning is unavailable here'); return null; }
    throw error;
  }
  const spawned = await new Promise(resolve => {
    worker.once('error', error => resolve(error));
    worker.once('spawn', () => resolve(null));
  });
  if (spawned?.code === 'EPERM') { t.skip('process spawning is unavailable here'); return null; }
  if (spawned) throw spawned;
  return worker;
}

async function closeWorker(worker) {
  if (!worker || worker.exitCode !== null) return;
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      worker.kill();
      reject(new Error('worker did not exit after close'));
    }, 10000);
    worker.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    worker.send({kind: 'close'});
  });
}

test('real worker runs an openai-chat streaming tool loop and executes the tool in its workspace', async t => {
  const workspace = path.join(BASE, 'ws-openai');
  fs.mkdirSync(workspace, {recursive: true});
  const conversationFile = conversationFileFor(path.join(BASE, 'task-openai'));
  const requestBodies = [];
  let requestNumber = 0;

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      void respond(req, res, chunks).catch(error => res.destroy(error));
    });
  });

  const frame = value => `data: ${JSON.stringify(value)}\n\n`;
  async function writeFrame(res, text, {split = false} = {}) {
    if (res.writableEnded || res.destroyed) return;
    if (split) {
      const cut = Math.floor(text.length / 2);
      res.write(text.slice(0, cut));
      await sleep(5);
      if (!res.writableEnded && !res.destroyed) res.write(text.slice(cut));
    } else {
      res.write(text);
    }
    await sleep(3);
  }

  async function respond(req, res, chunks) {
    requestBodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    requestNumber += 1;
    if (requestNumber > 2) {
      res.writeHead(400, {'content-type': 'application/json'});
      res.end(JSON.stringify({error: {message: 'unexpected extra request'}}));
      return;
    }
    res.writeHead(200, {'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'close'});
    if (requestNumber === 1) {
      const base = {id: 'chatcmpl-1', created: 1700000000, model: 'test-model'};
      const first = frame({
        ...base,
        choices: [{index: 0, delta: {role: 'assistant', tool_calls: [{
          index: 0, id: 'call_write', type: 'function',
          function: {name: 'write_', arguments: '{"path":"notes/tool.txt","con'},
        }]}, finish_reason: null}],
      });
      await writeFrame(res, first, {split: true});
      await writeFrame(res, frame({
        ...base,
        choices: [{index: 0, delta: {tool_calls: [{
          index: 0, function: {name: 'file', arguments: 'tent":"from worker tool"}'},
        }]}, finish_reason: null}],
      }));
      await writeFrame(res, frame({...base, choices: [{index: 0, delta: {}, finish_reason: 'tool_calls'}]}));
      await writeFrame(res, frame({
        ...base,
        choices: [],
        usage: {prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, prompt_tokens_details: {cached_tokens: 10}},
      }));
      await writeFrame(res, 'data: [DONE]\n\n');
    } else {
      const base = {id: 'chatcmpl-2', created: 1700000001, model: 'test-model'};
      await writeFrame(res, frame({...base, choices: [{index: 0, delta: {role: 'assistant', content: 'tool call '}, finish_reason: null}]}));
      await writeFrame(res, frame({...base, choices: [{index: 0, delta: {content: 'completed'}, finish_reason: null}]}));
      await writeFrame(res, frame({...base, choices: [{index: 0, delta: {}, finish_reason: 'stop'}]}));
      await writeFrame(res, frame({
        ...base,
        choices: [],
        usage: {prompt_tokens: 200, completion_tokens: 30, total_tokens: 230},
      }));
      await writeFrame(res, 'data: [DONE]\n\n');
    }
    res.end();
  }

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const provider = {
    name: 'local-chat',
    type: 'openai-chat',
    baseUrl: `http://127.0.0.1:${port}/v1`,
    apiKey: 'test-key',
    model: 'test-model',
    supportsTools: true,
    stream: true,
  };
  const task = {id: 'task-0123456789ab', provider, workspace};

  let worker = null;
  try {
    worker = await spawnWorker(t);
    if (!worker) return;
    const roundId = createRoundId();
    const messages = [];
    const terminal = await new Promise((resolve, reject) => {
      let outcome = null;
      const timer = setTimeout(() => reject(new Error('worker round timed out')), 20000);
      worker.on('message', message => {
        messages.push(message);
        if (message.kind === 'result' || message.kind === 'error') outcome = message;
        if (message.kind === 'released') {
          clearTimeout(timer);
          resolve(outcome);
        }
      });
      worker.once('exit', code => {
        clearTimeout(timer);
        reject(new Error(`worker exited early (${code})`));
      });
      worker.send(runMessage({
        roundId,
        task,
        ownerMarker: 'owner',
        round: {
          prompt: 'write the note using the tool',
          maxTokens: 128,
          effort: null,
          tools: buildMinimalTools(),
          budgetFile: null,
          conversationFile,
        },
      }));
    });

    assert.equal(terminal?.kind, 'result', terminal?.error);
    assert.equal(terminal.text, 'tool call completed');
    assert.equal(terminal.finishReason, 'completed');

    assert.equal(fs.readFileSync(path.join(workspace, 'notes', 'tool.txt'), 'utf8'), 'from worker tool');

    assert.equal(requestBodies.length, 2);
    const firstRequest = requestBodies[0];
    assert.equal(firstRequest.model, 'test-model');
    assert.equal(firstRequest.max_tokens, 128);
    assert.equal(firstRequest.stream, true);
    assert.deepEqual(firstRequest.stream_options, {include_usage: true});
    assert.equal('reasoning_effort' in firstRequest, false);
    assert.deepEqual(firstRequest.tools.map(tool => tool.function.name), ['bash', 'read_file', 'write_file']);
    assert.deepEqual(firstRequest.messages, [{role: 'user', content: 'write the note using the tool'}]);

    const secondRequest = requestBodies[1];
    assert.deepEqual(secondRequest.messages.map(message => message.role), ['user', 'assistant', 'tool']);
    const assistantMessage = secondRequest.messages[1];
    assert.equal(assistantMessage.tool_calls.length, 1);
    assert.equal(assistantMessage.tool_calls[0].id, 'call_write');
    assert.equal(assistantMessage.tool_calls[0].function.name, 'write_file');
    assert.deepEqual(JSON.parse(assistantMessage.tool_calls[0].function.arguments), {
      path: 'notes/tool.txt',
      content: 'from worker tool',
    });
    assert.deepEqual(secondRequest.messages[2], {
      role: 'tool',
      tool_call_id: 'call_write',
      content: 'Written 16 bytes to notes/tool.txt',
    });

    const events = messages.filter(message => message.kind === 'event').map(message => message.notification.params.event);
    const usageEvents = events.filter(event => event.type === 'provider/usage');
    assert.equal(usageEvents.length, 2);
    assert.deepEqual(usageEvents[0].data, {
      id: 'chatcmpl-1',
      provider: 'local-chat',
      model: 'test-model',
      turn: null,
      step: null,
      usage: {inputTokens: 90, cacheReadTokens: 10, cacheWriteTokens: 0, outputTokens: 20, totalTokens: 120},
    });
    assert.equal(usageEvents[0].time, 1700000000000);
    assert.deepEqual(usageEvents[1].data.usage, {
      inputTokens: 200,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 30,
      totalTokens: 230,
    });
    assert.equal(usageEvents[1].time, 1700000001000);
    assert.equal(events.filter(event => event.type === 'provider/step-start').length, 2);
    const completes = events.filter(event => event.type === 'provider/request-complete');
    assert.deepEqual(completes.map(event => event.data.toolCalls), [1, 0]);

    const stored = readConversation(conversationFile);
    assert.equal(stored.error, null);
    assert.equal(stored.rounds.length, 1);
    assert.equal(stored.rounds[0].roundId, roundId);
    assert.equal(stored.rounds[0].provider, 'local-chat');
    assert.equal(stored.rounds[0].model, 'test-model');
    assert.equal(stored.rounds[0].finishReason, 'completed');
    assert.deepEqual(stored.rounds[0].messages.map(message => message.role), ['user', 'assistant', 'tool', 'assistant']);
    assert.equal(stored.rounds[0].messages[3].content, 'tool call completed');
  } finally {
    await closeWorker(worker);
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
  }
});

test('manager, real worker, DSH adapter, budget file, and task-budget plugin run as one chain', async t => {
  const workspace = path.join(BASE, 'ws-dsh');
  const managerRoot = path.join(BASE, 'manager-root');
  fs.mkdirSync(workspace, {recursive: true});
  fs.mkdirSync(managerRoot, {recursive: true});
  fs.mkdirSync(path.join(BASE, 'tmp'), {recursive: true});
  const context = createRuntimeContext({
    here: PROTOTYPE_DIR,
    env: {
      WAXWING_HOME: managerRoot,
      WAXWING_PROVIDERS_DIR: TEST_PROVIDERS,
      WAXWING_LOCAL_CONFIG: TEST_LOCAL_CONFIG,
      WAXWING_PORT: '43199',
      WAXWING_DSH_REPO: FIXTURE_DSH,
    },
  });
  const forkWorker = (task, runtime = {}) => fork(WORKER, [
    `--waxwing-owner=${runtime.ownerMarker}`,
    `--waxwing-task=${task.id}`,
  ], {
    cwd: REPO,
    windowsHide: true,
    env: {
      ...process.env,
      WAXWING_HOME: managerRoot,
      WAXWING_PROVIDERS_DIR: TEST_PROVIDERS,
      WAXWING_LOCAL_CONFIG: TEST_LOCAL_CONFIG,
      WAXWING_OWNER_MARKER: runtime.ownerMarker,
      WAXWING_TASK_ID: task.id,
      WAXWING_DSH_REPO: FIXTURE_DSH,
      TMP: path.join(BASE, 'tmp'),
      TEMP: path.join(BASE, 'tmp'),
      TMPDIR: path.join(BASE, 'tmp'),
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  const manager = createManager({context, forkWorker});
  let created = null;
  try {
    try {
      created = await manager.action('create', {
        workspace,
        workspaceMode: 'shared',
        prompt: 'chain check',
        plan: 'p',
        criteria: 'c',
        maxTokens: 2048,
      });
    } catch (error) {
      if (/EPERM/.test(error.message)) { t.skip('process spawning is unavailable here'); return; }
      throw error;
    }
    const first = await manager.action('wait', {id: created.id, timeoutSeconds: 20});
    if (first.status === 'failed' && /EPERM/.test(first.error ?? '')) {
      t.skip('process spawning is unavailable here');
      return;
    }
    assert.equal(first.status, 'awaiting_review', first.error);
    assert.equal(first.provider, 'deepseek-flash');
    assert.equal(first.sessionId, created.sessionId);
    assert.equal(first.usage.requests, 1);
    assert.equal(first.usage.inputTokens, 10);
    assert.equal(first.usage.outputTokens, 3);
    assert.equal(first.usage.available, true);

    const directory = first.dataDirectory;
    const budgetFile = path.join(directory, 'budget.json');
    assert.equal(readRoundBudget(budgetFile), 2048);
    const budgetDocument = JSON.parse(fs.readFileSync(budgetFile, 'utf8'));
    assert.equal(budgetDocument.maxTokens, 2048);
    assert.equal(Number.isFinite(Date.parse(budgetDocument.updatedAt)), true);

    const patch = JSON.parse(fs.readFileSync(path.join(directory, 'runtime.patch.json'), 'utf8'));
    const inserted = patch.flatMap(row => row.insert ?? []).find(row => row.id === 'task-budget');
    assert.ok(inserted, 'runtime patch inserts the task-budget plugin');
    assert.equal(samePath(inserted.name, path.join(REPO, 'src', 'providers', 'budget-plugin.mjs')), true);
    assert.equal(samePath(inserted.config.budgetFile, budgetFile), true);

    const firstResult = await manager.action('status', {id: created.id, view: 'result'});
    assert.match(firstResult.text, new RegExp(`^maxTokens=2048;session=${created.sessionId};run=1$`));

    const eventsAfterFirst = fs.readFileSync(path.join(directory, 'events.jsonl'), 'utf8')
      .trim().split('\n').map(line => JSON.parse(line));
    const usageNotifications = eventsAfterFirst
      .filter(record => record.kind === 'event')
      .map(record => record.notification.params.event)
      .filter(event => event.type === 'provider/usage');
    assert.equal(usageNotifications.length, 1);
    assert.deepEqual(usageNotifications[0].data, {
      id: 'msg-1',
      provider: 'deepseek-official',
      model: 'deepseek-flash',
      turn: 1,
      step: 1,
      usage: {inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 3, totalTokens: 13},
    });
    const stepStarts = eventsAfterFirst
      .filter(record => record.kind === 'event')
      .map(record => record.notification.params.event)
      .filter(event => event.type === 'provider/step-start');
    assert.equal(stepStarts.length, 1);

    const taskAfterFirst = JSON.parse(fs.readFileSync(path.join(directory, 'task.json'), 'utf8'));
    assert.equal(taskAfterFirst.status, 'awaiting_review');
    assert.equal(taskAfterFirst.rounds.length, 1);
    assert.equal(taskAfterFirst.rounds[0].maxTokens, 2048);
    assert.match(taskAfterFirst.rounds[0].result.text, /^maxTokens=2048;/);

    await manager.action('rework', {id: created.id, prompt: 'second round', maxTokens: 4096});
    const second = await manager.action('wait', {id: created.id, timeoutSeconds: 20});
    assert.equal(second.status, 'awaiting_review', second.error);
    assert.equal(second.maxTokens, 4096);
    assert.equal(second.usage.requests, 2);
    assert.equal(second.usage.inputTokens, 20);
    assert.equal(second.usage.outputTokens, 6);
    assert.equal(readRoundBudget(budgetFile), 4096);
    const secondResult = await manager.action('status', {id: created.id, view: 'result'});
    assert.match(secondResult.text, new RegExp(`^maxTokens=4096;session=${created.sessionId};run=2$`));

    const taskAfterSecond = JSON.parse(fs.readFileSync(path.join(directory, 'task.json'), 'utf8'));
    assert.equal(taskAfterSecond.rounds.length, 2);
    assert.equal(taskAfterSecond.rounds[0].maxTokens, 2048);
    assert.equal(taskAfterSecond.rounds[1].maxTokens, 4096);
    assert.match(taskAfterSecond.rounds[1].result.text, /run=2$/);
    const eventsAfterSecond = fs.readFileSync(path.join(directory, 'events.jsonl'), 'utf8')
      .trim().split('\n').map(line => JSON.parse(line));
    const usageAfterSecond = eventsAfterSecond
      .filter(record => record.kind === 'event')
      .map(record => record.notification.params.event)
      .filter(event => event.type === 'provider/usage');
    assert.equal(usageAfterSecond.length, 2);
    assert.equal(usageAfterSecond[1].data.id, 'msg-2');
  } finally {
    await manager.shutdown();
  }
});
