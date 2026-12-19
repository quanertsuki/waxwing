import fs from 'node:fs';
import path from 'node:path';
import {atomicWriteText, beginReplace, sha256} from '../storage/durable-file.mjs';
import {DEFAULT_PAGE_LIMIT, pageOf, safeOffset, safePageLimit} from '../view/page.mjs';

/**
 * Build the aggregate research report. `begin` opens one replace transaction
 * so the repository can save the report and the batch carrying its hash as a
 * single commit; `collect` is the standalone write-and-commit helper. Reads
 * are best-effort: a damaged shard file is reported inside the document
 * instead of making the whole collection fail.
 */
export class ResearchReport {
  constructor({reportsDir, repository, files = fs, digestText = sha256}) {
    if (!repository) throw new Error('repository dependency is required');
    this.reportsDir = path.resolve(reportsDir);
    this.repository = repository;
    this.files = files;
    this.digestText = digestText;
  }

  file(id) {
    return path.join(this.reportsDir, `${id}.md`);
  }

  content(batch) {
    const sections = batch.shards.map(shard => {
      const resultFile = this.repository.resultFile(batch.id, shard.id);
      const errorFile = this.repository.errorFile(batch.id, shard.id);
      let result = '';
      let resultError = null;
      try {
        if (this.files.existsSync(resultFile)) {
          result = this.files.readFileSync(resultFile, 'utf8').trim();
        }
      } catch (error) {
        resultError = error.message;
      }
      let error = shard.error ?? null;
      if (!error) {
        try {
          if (this.files.existsSync(errorFile)) {
            error = this.files.readFileSync(errorFile, 'utf8').trim();
          }
        } catch (readError) {
          error = `error file unreadable: ${readError.message}`;
        }
      }
      const captureError = shard.captureError
        ? `Capture error: ${shard.captureError}`
        : null;
      return [
        `## ${shard.subject}`,
        '',
        `- Shard: ${shard.id}`,
        `- Status: ${shard.status}`,
        `- Task: ${shard.taskId ?? '(not created)'}`,
        shard.url ? `- Source: ${shard.url}` : null,
        shard.workspace ? `- Scratch workspace: ${shard.workspace}` : null,
        '',
        result || (resultError ? `_Result could not be read: ${resultError}_` : '_No result captured._'),
        error ? `\n### Error\n\n${error}` : null,
        captureError ? `\n### Capture\n\n${captureError}` : null,
      ].filter(value => value !== null && value !== undefined).join('\n');
    });
    return [
      `# Waxwing research: ${batch.title}`,
      '',
      batch.question,
      '',
      `- Batch: ${batch.id}`,
      `- Status: ${batch.status}`,
      `- Created: ${batch.createdAt}`,
      `- Shards: ${batch.shards.length}`,
      '',
      sections.join('\n\n'),
      '',
    ].join('\n');
  }

  write(batch, content) {
    const file = this.file(batch.id);
    this.files.mkdirSync(this.reportsDir, {recursive: true});
    return atomicWriteText(file, content, {files: this.files});
  }

  /** Prepare an atomic report replacement; the caller must commit or roll back. */
  begin(batch) {
    const content = this.content(batch);
    this.files.mkdirSync(this.reportsDir, {recursive: true});
    const report = beginReplace(this.file(batch.id), content, {
      files: this.files,
      digest: this.digestText,
    });
    return {...report, page: (options = {}) => this.page(content, options)};
  }

  page(content, options = {}) {
    const offset = options.offset === undefined ? 0 : safeOffset(options.offset);
    const limit = options.limit === undefined ? DEFAULT_PAGE_LIMIT : safePageLimit(options.limit);
    return pageOf(content, offset, limit);
  }

  collect(batch, options = {}) {
    const content = this.content(batch);
    const page = this.page(content, options);
    this.files.mkdirSync(this.reportsDir, {recursive: true});
    const report = beginReplace(this.file(batch.id), content, {
      files: this.files,
      digest: this.digestText,
    });
    report.commit();
    return {file: report.file, reportHash: report.hash, page};
  }
}
