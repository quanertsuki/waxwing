// Direct contract tests for the Git workspace module: inspection, status and
// diff output, and worktree lifecycle with structured error codes.
import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {
  requireGit,
  inspectGitWorkspace,
  worktreeIdentity,
  gitStatus,
  gitDiff,
  createWorktree,
  removeWorktree,
  rollbackWorktree,
} from '../../src/workspace/git.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BASE = path.join(HERE, '.tmp', `git-module-${process.pid}`);
fs.rmSync(BASE, {recursive: true, force: true});
fs.mkdirSync(BASE, {recursive: true});
// Directories under the repository are still inside its work tree, so the
// non-Git fixtures live in the system scratch directory instead.
const OUTSIDE = fs.mkdtempSync(path.join(os.tmpdir(), 'waxwing-git-outside-'));
after(() => fs.rmSync(OUTSIDE, {recursive: true, force: true}));

let gitAvailable = true;
try { execFileSync('git', ['--version'], {stdio: 'ignore', windowsHide: true}); } catch { gitAvailable = false; }

const canonical = target => fs.realpathSync.native ? fs.realpathSync.native(target) : fs.realpathSync(target);
const samePath = (a, b) => {
  if (!a || !b) return false;
  const left = path.resolve(a), right = path.resolve(b);
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
};

function git(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function makeRepo(name, {commit = true} = {}) {
  const repo = path.join(BASE, name);
  fs.mkdirSync(repo, {recursive: true});
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.name', 'Waxwing Tests']);
  git(repo, ['config', 'user.email', 'tests@waxwing.invalid']);
  fs.writeFileSync(path.join(repo, 'README.md'), '# fixture\n');
  if (commit) {
    git(repo, ['add', 'README.md']);
    git(repo, ['commit', '-m', 'fixture']);
  }
  return repo;
}

test('requireGit returns trimmed stdout and throws a structured error on failure', {skip: !gitAvailable}, () => {
  const repo = makeRepo('require-git');
  assert.equal(requireGit(repo, ['rev-parse', '--is-inside-work-tree']), 'true');

  const outside = path.join(OUTSIDE, 'not-a-repo');
  fs.mkdirSync(outside, {recursive: true});
  let caught = null;
  try {
    requireGit(outside, ['rev-parse', '--show-toplevel'], 'Resolve Git root');
  } catch (error) {
    caught = error;
  }
  assert.ok(caught);
  assert.equal(caught.code, 'GIT_COMMAND_FAILED');
  assert.match(caught.message, /^Resolve Git root failed: /);
  assert.equal(typeof caught.stdout, 'string');
  assert.equal(typeof caught.stderr, 'string');
  assert.ok(caught.stderr.length > 0 || caught.stdout.length > 0);
});

test('inspectGitWorkspace reports non-Git directories and clean or dirty repositories', {skip: !gitAvailable}, () => {
  const outside = path.join(OUTSIDE, 'inspect-outside');
  fs.mkdirSync(outside, {recursive: true});
  const nonGit = inspectGitWorkspace(outside);
  assert.equal(nonGit.isGit, false);
  assert.equal(samePath(nonGit.workspace, canonical(outside)), true);

  const repo = makeRepo('inspect-repo');
  const clean = inspectGitWorkspace(repo);
  assert.equal(clean.isGit, true);
  assert.equal(samePath(clean.workspace, canonical(repo)), true);
  assert.equal(samePath(clean.repoRoot, canonical(repo)), true);
  assert.match(clean.baseCommit, /^[0-9a-f]{40}$/);
  assert.equal(clean.dirty, false);
  assert.equal(clean.status, '');
  assert.equal(clean.workspaceRelative, '');

  const sub = path.join(repo, 'nested', 'workspace');
  fs.mkdirSync(sub, {recursive: true});
  const nested = inspectGitWorkspace(sub);
  assert.equal(nested.isGit, true);
  assert.equal(samePath(nested.repoRoot, canonical(repo)), true);
  assert.equal(nested.workspaceRelative, path.join('nested', 'workspace'));

  fs.writeFileSync(path.join(sub, 'draft.txt'), 'uncommitted\n');
  const dirty = inspectGitWorkspace(sub);
  assert.equal(dirty.dirty, true);
  assert.match(dirty.status, /draft\.txt/);
});

test('gitStatus and gitDiff surface tracked and untracked changes', {skip: !gitAvailable}, () => {
  const repo = makeRepo('status-diff');
  assert.match(gitStatus(repo), /^## /);
  assert.equal(gitDiff(repo), '');

  fs.writeFileSync(path.join(repo, 'README.md'), '# fixture\nchanged line\n');
  fs.writeFileSync(path.join(repo, 'untracked.txt'), 'new\n');
  const status = gitStatus(repo);
  assert.match(status, / M README\.md/);
  assert.match(status, /\?\? untracked\.txt/);
  const diff = gitDiff(repo);
  assert.match(diff, /diff --git a\/README\.md b\/README\.md/);
  assert.match(diff, /^\+changed line$/m);

  const outside = path.join(OUTSIDE, 'status-outside');
  fs.mkdirSync(outside, {recursive: true});
  const outsideStatus = gitStatus(outside);
  assert.equal(typeof outsideStatus, 'string');
  assert.ok(outsideStatus.length > 0);

  const unborn = makeRepo('status-unborn', {commit: false});
  git(unborn, ['add', 'README.md']);
  fs.writeFileSync(path.join(unborn, 'README.md'), '# fixture\nstaged then edited\n');
  const unbornDiff = gitDiff(unborn);
  assert.match(unbornDiff, /^\+staged then edited$/m);
});

test('worktreeIdentity identifies the checkout root and branch', {skip: !gitAvailable}, () => {
  const repo = makeRepo('identity-repo');
  const identity = worktreeIdentity(repo);
  assert.equal(samePath(identity.root, canonical(repo)), true);
  assert.equal(identity.branch, 'main');
  assert.equal(identity.error, null);

  const outside = path.join(OUTSIDE, 'identity-outside');
  fs.mkdirSync(outside, {recursive: true});
  const missing = worktreeIdentity(outside);
  assert.equal(missing.root, null);
  assert.equal(missing.branch, null);
  assert.equal(typeof missing.error, 'string');
  assert.ok(missing.error.length > 0);
});

test('createWorktree creates an isolated branch, rejects duplicates, and removeWorktree protects dirty work', {skip: !gitAvailable}, () => {
  const repo = makeRepo('worktree-lifecycle');
  const baseCommit = git(repo, ['rev-parse', 'HEAD']);
  const worktreePath = path.join(BASE, 'wt-lifecycle');
  const branch = 'waxwing/task-lifecycle';

  const created = createWorktree({repoRoot: repo, worktreePath, branch, baseCommit});
  assert.deepEqual(created, {worktreePath, branch, baseCommit});
  assert.ok(fs.existsSync(worktreePath));
  const identity = worktreeIdentity(worktreePath);
  assert.equal(samePath(identity.root, canonical(worktreePath)), true);
  assert.equal(identity.branch, branch);
  assert.equal(identity.error, null);

  let existsError = null;
  try {
    createWorktree({repoRoot: repo, worktreePath, branch: 'waxwing/task-other', baseCommit});
  } catch (error) {
    existsError = error;
  }
  assert.ok(existsError);
  assert.equal(existsError.code, 'WORKTREE_EXISTS');

  let duplicateBranch = null;
  try {
    createWorktree({repoRoot: repo, worktreePath: path.join(BASE, 'wt-duplicate-branch'), branch, baseCommit});
  } catch (error) {
    duplicateBranch = error;
  }
  assert.ok(duplicateBranch);
  assert.equal(duplicateBranch.code, 'GIT_COMMAND_FAILED');

  fs.writeFileSync(path.join(worktreePath, 'dirty.txt'), 'do not delete\n');
  let dirtyError = null;
  try {
    removeWorktree({repoRoot: repo, worktreePath});
  } catch (error) {
    dirtyError = error;
  }
  assert.ok(dirtyError);
  assert.equal(dirtyError.code, 'WORKTREE_DIRTY');
  assert.ok(fs.existsSync(path.join(worktreePath, 'dirty.txt')));

  fs.rmSync(path.join(worktreePath, 'dirty.txt'));
  assert.deepEqual(removeWorktree({repoRoot: repo, worktreePath}), {removed: true, branchRetained: true});
  assert.equal(fs.existsSync(worktreePath), false);
  assert.equal(git(repo, ['branch', '--list', branch]), branch);
  assert.deepEqual(removeWorktree({repoRoot: repo, worktreePath}), {
    removed: false,
    reason: 'worktree path is already absent',
  });
});

test('rollbackWorktree force-removes the worktree and deletes its branch', {skip: !gitAvailable}, () => {
  const repo = makeRepo('worktree-rollback');
  const baseCommit = git(repo, ['rev-parse', 'HEAD']);
  const worktreePath = path.join(BASE, 'wt-rollback');
  const branch = 'waxwing/task-rollback';
  createWorktree({repoRoot: repo, worktreePath, branch, baseCommit});
  fs.writeFileSync(path.join(worktreePath, 'dirty.txt'), 'discarded\n');

  rollbackWorktree({repoRoot: repo, worktreePath, branch});
  assert.equal(fs.existsSync(worktreePath), false);
  assert.equal(git(repo, ['branch', '--list', branch]), '');
  assert.equal(git(repo, ['worktree', 'list', '--porcelain']).includes(worktreePath), false);

  // Missing worktree and branch are tolerated so rollback stays idempotent.
  rollbackWorktree({repoRoot: repo, worktreePath: path.join(BASE, 'wt-absent'), branch: 'waxwing/task-absent'});
});
