import fs from 'node:fs';
import path from 'node:path';
import {deepFreeze} from '../storage/record.mjs';
import {aggregateBatchStatus} from './state.mjs';

export const BATCH_ID = /^research-[a-f0-9]{12}$/;
export const SHARD_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

export const ORPHANED_SHARD_ERROR =
  'Research shard was planned but no task was created before restart';

/**
 * Own research batch storage with the same rules as TaskRepository:
 *
 *   * Every indexed batch is deeply frozen; a change is a new record passed to
 *     `commit`. `load` can never be edited in place.
 *   * `commit(batch, {report})` persists batch.json and a prepared report as one
 *     unit. If the batch write fails, the report is rolled back and neither the
 *     file nor the index changes. On success the batch carries the report hash.
 *   * restore reconciles crash-window planned shards by committing a new record
 *     instead of mutating the stored one.
 * Callers never touch batch files directly.
 */
export class ResearchRepository {
  constructor({
    batchesDir,
    atomicJson,
    files = fs,
    now = () => new Date().toISOString(),
  }) {
    if (typeof atomicJson !== 'function') throw new Error('atomicJson dependency is required');
    this.batchesDir = path.resolve(batchesDir);
    this.atomicJson = atomicJson;
    this.files = files;
    this.now = now;
    this.batches = new Map();
  }

  batchDirectory(id) {
    if (!BATCH_ID.test(id ?? '')) throw new Error('Invalid research batch ID');
    return path.join(this.batchesDir, id);
  }

  batchFile(id) {
    return path.join(this.batchDirectory(id), 'batch.json');
  }

  resultFile(batchId, shardId) {
    if (!SHARD_ID.test(shardId ?? '')) throw new Error('Invalid shard ID');
    return path.join(this.batchDirectory(batchId), 'shards', `${shardId}.md`);
  }

  errorFile(batchId, shardId) {
    if (!SHARD_ID.test(shardId ?? '')) throw new Error('Invalid shard ID');
    return path.join(this.batchDirectory(batchId), 'shards', `${shardId}.error.txt`);
  }

  /**
   * The single batch write path. An optional prepared report transaction is
   * committed only after batch.json is durable and rolled back if any part of
   * preparing or writing the record fails.
   */
  commit(batch, {report = null} = {}) {
    if (!batch || typeof batch !== 'object') throw new Error('research batch record is required');
    if (report && (
      typeof report.hash !== 'string' ||
      typeof report.commit !== 'function' ||
      typeof report.rollback !== 'function'
    )) {
      throw new Error('prepared report transaction is required');
    }
    let next;
    try {
      next = deepFreeze({
        ...batch,
        ...(report ? {reportHash: report.hash} : {}),
        updatedAt: this.now(),
      });
      this.atomicJson(this.batchFile(next.id), next);
    } catch (error) {
      report?.rollback();
      throw error;
    }
    this.batches.set(next.id, next);
    if (report) report.commit();
    return next;
  }

  save(batch, options) {
    return this.commit(batch, options);
  }

  load(id) {
    if (this.batches.has(id)) return this.batches.get(id);
    const file = this.batchFile(id);
    const batch = JSON.parse(this.files.readFileSync(file, 'utf8'));
    if (batch.id !== id) throw new Error(`Research batch ID mismatch in ${file}`);
    const next = deepFreeze(batch);
    this.batches.set(id, next);
    return next;
  }

  /**
   * Load every stored batch and settle the crash window where a batch was
   * saved before any shard task existed. A dirty batch is committed as a new
   * record; the stored record is never mutated in place.
   */
  restore() {
    if (!this.files.existsSync(this.batchesDir)) return 0;
    let count = 0;
    for (const name of this.files.readdirSync(this.batchesDir)) {
      if (!BATCH_ID.test(name)) continue;
      const file = this.batchFile(name);
      if (!this.files.existsSync(file)) continue;
      try {
        const batch = JSON.parse(this.files.readFileSync(file, 'utf8'));
        if (batch.id !== name) continue;
        let dirty = false;
        const shards = (batch.shards ?? []).map(shard => {
          if (shard.status === 'planned' && !shard.taskId) {
            dirty = true;
            return {
              ...shard,
              status: 'failed',
              orphaned: true,
              error: ORPHANED_SHARD_ERROR,
              resultCaptured: true,
            };
          }
          return shard;
        });
        if (dirty) {
          const next = {...batch, shards};
          next.status = aggregateBatchStatus(next);
          this.commit(next);
        } else {
          this.batches.set(name, deepFreeze(batch));
        }
        count += 1;
      } catch {
        // A damaged batch never prevents the rest of the manager from loading.
      }
    }
    return count;
  }
}
