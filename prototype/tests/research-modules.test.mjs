// Research sub-modules directly: storage and restart reconciliation, evidence
// reading, and the aggregate report. No manager, runtime, or task record.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {ResearchRepository, ORPHANED_SHARD_ERROR} from '../../src/research/repository.mjs';
import {ResearchCapture} from '../../src/research/capture.mjs';
import {ResearchReport} from '../../src/research/report.mjs';
import {sha256} from '../../src/storage/durable-file.mjs';

const BATCH = 'research-abcdefabcdef';

function root() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'waxwing-research-modules-'));
}

function atomicJson(file, value) {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
}

function batch(overrides = {}) {
  return {
    schemaVersion: 1,
    id: BATCH,
    title: 'Modules',
    question: 'What is true?',
    criteria: 'cite sources',
    createdAt: '2026-10-28T01:00:00.000Z',
    updatedAt: '2026-10-28T01:00:00.000Z',
    cancelRequested: false,
    status: 'running',
    reportHash: null,
    shards: [],
    ...overrides,
  };
}

function repositoryFor(dir) {
  return new ResearchRepository({
    batchesDir: path.join(dir, 'research'),
    atomicJson,
    now: () => '2026-10-28T02:00:00.000Z',
  });
}

test('the repository saves, caches, reloads, and rejects invalid IDs', () => {
  const dir = root();
  const repository = repositoryFor(dir);
  const saved = repository.save(batch());
  assert.equal(saved.updatedAt, '2026-10-28T02:00:00.000Z');
  assert.equal(repository.load(BATCH), saved);
  assert.equal(JSON.parse(fs.readFileSync(repository.batchFile(BATCH), 'utf8')).id, BATCH);
  assert.equal(Object.isFrozen(saved), true);
  assert.throws(() => { saved.status = 'failed'; }, /read only/);

  const nested = repository.save(batch({shards: [{id: 'shard-one', status: 'running'}]}));
  assert.equal(Object.isFrozen(nested.shards), true);
  assert.equal(Object.isFrozen(nested.shards[0]), true);
  assert.throws(() => { nested.shards[0].status = 'completed'; }, /read only/);
  assert.throws(() => { nested.shards.push({}); }, /read only|not extensible/);

  const reloaded = repositoryFor(dir);
  assert.equal(reloaded.load(BATCH).title, 'Modules');
  assert.equal(Object.isFrozen(reloaded.load(BATCH).shards[0]), true);
  assert.throws(() => reloaded.batchDirectory('research-nope'), /Invalid research batch ID/);
  assert.throws(() => reloaded.resultFile(BATCH, 'Bad Shard'), /Invalid shard ID/);
});

test('restore commits a new frozen batch instead of mutating the stored shards', () => {
  const dir = root();
  const repository = repositoryFor(dir);
  const original = repository.save(batch({
    status: 'running',
    shards: [
      {id: 'shard-one', subject: 'Never started', status: 'planned', taskId: null},
      {id: 'shard-two', subject: 'Already done', status: 'completed', taskId: 'task-0123456789ab'},
    ],
  }));
  const originalShard = original.shards[0];

  const reloaded = repositoryFor(dir);
  assert.equal(reloaded.restore(), 1);
  const stored = reloaded.load(BATCH);
  assert.equal(Object.isFrozen(stored), true);
  assert.equal(Object.isFrozen(stored.shards[0]), true);
  assert.notEqual(stored, original);
  assert.notEqual(stored.shards[0], originalShard);
  assert.equal(originalShard.status, 'planned', 'the pre-restore record stays untouched');
  assert.equal(stored.shards[0].status, 'failed');
  assert.equal(stored.shards[0].orphaned, true);
  assert.equal(stored.shards[0].error, ORPHANED_SHARD_ERROR);
  assert.equal(stored.shards[1].status, 'completed');
  assert.equal(stored.status, 'partial');
});

test('a prepared report and its hash commit together and roll back as one unit', () => {
  const dir = root();
  let fail = false;
  const batchesDir = path.join(dir, 'research');
  const reportsDir = path.join(dir, 'reports');
  const repository = new ResearchRepository({
    batchesDir,
    now: () => '2026-10-28T02:00:00.000Z',
    atomicJson: (file, value) => {
      if (fail) throw new Error('disk full');
      atomicJson(file, value);
    },
  });
  const report = new ResearchReport({reportsDir, repository});
  const shard = {
    id: 'shard-one',
    subject: 'One',
    status: 'completed',
    taskId: 'task-0123456789ab',
    workspace: null,
  };
  const initial = repository.save(batch({shards: [shard]}));
  fs.mkdirSync(path.dirname(repository.resultFile(BATCH, 'shard-one')), {recursive: true});
  fs.writeFileSync(repository.resultFile(BATCH, 'shard-one'), 'first evidence');

  const first = report.begin(initial);
  const committed = repository.commit(initial, {report: first});
  const firstContent = fs.readFileSync(report.file(BATCH), 'utf8');
  assert.equal(committed.reportHash, sha256(firstContent));
  assert.equal(JSON.parse(fs.readFileSync(repository.batchFile(BATCH), 'utf8')).reportHash, sha256(firstContent));
  assert.equal(committed.updatedAt, '2026-10-28T02:00:00.000Z');

  fs.writeFileSync(repository.resultFile(BATCH, 'shard-one'), 'second evidence');
  const pending = report.begin(committed);
  fail = true;
  assert.throws(() => repository.commit(committed, {report: pending}), /disk full/);
  assert.equal(fs.readFileSync(report.file(BATCH), 'utf8'), firstContent, 'the previous report is restored');
  assert.equal(repository.load(BATCH).reportHash, sha256(firstContent), 'the index keeps the old hash');
  assert.equal(
    JSON.parse(fs.readFileSync(repository.batchFile(BATCH), 'utf8')).reportHash,
    sha256(firstContent),
    'the stored batch keeps the old hash',
  );

  fail = false;
  const retried = repository.commit(committed, {report: report.begin(committed)});
  const secondContent = fs.readFileSync(report.file(BATCH), 'utf8');
  assert.notEqual(secondContent, firstContent);
  assert.equal(retried.reportHash, sha256(secondContent));
  assert.equal(JSON.parse(fs.readFileSync(repository.batchFile(BATCH), 'utf8')).reportHash, retried.reportHash);
  assert.equal(repository.load(BATCH), retried);
});

test('capture reads the task result or the workspace fallback and writes evidence', async () => {
  const dir = root();
  const repository = repositoryFor(dir);
  const capture = new ResearchCapture({repository});
  const stored = repository.save(batch());
  const workspace = path.join(dir, 'workspace');
  fs.mkdirSync(workspace, {recursive: true});
  const shard = {id: 'shard-one', workspace};

  assert.equal(await capture.read(stored, shard, {resultText: 'task evidence'}), 'task evidence');
  assert.equal(fs.readFileSync(repository.resultFile(BATCH, 'shard-one'), 'utf8'), 'task evidence');

  fs.writeFileSync(path.join(workspace, 'research-result.md'), 'workspace evidence');
  assert.equal(await capture.read(stored, shard, {resultText: ''}), 'workspace evidence');
  assert.equal(fs.readFileSync(repository.resultFile(BATCH, 'shard-one'), 'utf8'), 'workspace evidence');

  capture.writeError(stored, shard, 'provider failed');
  assert.equal(fs.readFileSync(repository.errorFile(BATCH, 'shard-one'), 'utf8'), 'provider failed');
});

test('the report is stable, paged, and shows shard errors without failing', () => {
  const dir = root();
  const repository = repositoryFor(dir);
  const report = new ResearchReport({reportsDir: path.join(dir, 'reports'), repository});
  const stored = batch({shards: [
    {id: 'shard-one', subject: 'One', status: 'completed', taskId: 'task-0123456789ab', workspace: null},
    {id: 'shard-two', subject: 'Two', status: 'failed', taskId: 'task-0123456789ac', workspace: null,
      error: 'provider failed'},
  ]});
  fs.mkdirSync(path.join(repository.batchDirectory(BATCH), 'shards'), {recursive: true});
  fs.writeFileSync(repository.resultFile(BATCH, 'shard-one'), 'usable evidence');

  const first = report.collect(stored, {limit: 40});
  const second = report.collect(stored, {limit: 40});
  assert.equal(first.reportHash, second.reportHash);
  assert.match(first.reportHash, /^[a-f0-9]{64}$/);
  assert.equal(first.page.limit, 40);
  assert.equal(first.page.text.length, 40);
  assert.equal(first.page.nextOffset, 40);
  assert.equal(first.page.complete, false);
  assert.match(fs.readFileSync(first.file, 'utf8'), /usable evidence/);
  assert.match(fs.readFileSync(first.file, 'utf8'), /provider failed/);

  const whole = report.content(stored);
  assert.match(whole, /# Waxwing research: Modules/);
  assert.match(whole, /## One/);
  assert.match(whole, /### Error/);
});
