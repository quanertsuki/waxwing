import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {
  checkReleaseTree,
  discoverDesktopSources,
  discoverSourceModules,
  findMachineSpecificPath,
  manifestRequired,
  packagedRequired,
  required,
  walk,
} from '../../scripts/check-release-tree.mjs';
import {packageFiles} from '../../scripts/package-files.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP = path.resolve(HERE, '../../src/app.mjs');

test('the release tree requires every source module, discovered from src/', () => {
  const onDisk = walk(path.resolve(HERE, '../../src'))
    .filter(file => file.endsWith('.mjs'))
    .map(file => `src/${file}`);
  assert.ok(onDisk.length > 0);
  for (const file of onDisk) {
    assert.ok(required.includes(file), `release tree omits source module: ${file}`);
  }
  for (const file of [
    'src/adapters/cli.mjs',
    'src/adapters/mcp.mjs',
    'src/providers/registry.mjs',
    'src/runtime/identity.mjs',
    'src/workspace/git.mjs',
  ]) {
    assert.ok(required.includes(file), `previously missing module is still absent: ${file}`);
  }
});

test('source discovery follows the directory instead of a static list', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'waxwing-src-discovery-'));
  try {
    fs.mkdirSync(path.join(root, 'src', 'nested'), {recursive: true});
    fs.writeFileSync(path.join(root, 'src', 'nested', 'example.mjs'), '');
    fs.writeFileSync(path.join(root, 'src', 'root.mjs'), '');
    fs.writeFileSync(path.join(root, 'src', 'notes.json'), '{}');
    assert.deepEqual(discoverSourceModules(root), ['src/nested/example.mjs', 'src/root.mjs']);
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});

test('the release tree requires every path exported by the public composition root', () => {
  const source = fs.readFileSync(APP, 'utf8');
  const specifiers = [...source.matchAll(/from\s+['"]([^'"]+)['"]/g)].map(match => match[1]);
  assert.ok(specifiers.length > 0, 'src/app.mjs must export at least one module');

  for (const specifier of specifiers) {
    assert.ok(specifier.startsWith('.'), `public export must be local: ${specifier}`);
    const entry = path.posix.normalize(
      path.posix.join('src', specifier),
    );
    assert.ok(required.includes(entry), `release tree omits public export: ${entry}`);
  }
  assert.ok(required.includes('src/tasks/lifecycle.mjs'));
});

test('the release check reports a missing public lifecycle module', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'waxwing-release-tree-'));
  try {
    for (const file of required) {
      if (file === 'src/tasks/lifecycle.mjs') continue;
      const target = path.join(root, file);
      fs.mkdirSync(path.dirname(target), {recursive: true});
      fs.writeFileSync(target, '');
    }
    const result = checkReleaseTree({root, releaseFiles: walk(root)});
    assert.ok(result.errors.includes('missing required release file: src/tasks/lifecycle.mjs'));
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});

test('the release check scans files for machine-specific paths', () => {
  const legacy = ['I:', 'DS_subagent'].join('\\');
  const legacyNested = ['H:', 'CodeXProj', 'DS_subagent'].join('\\');
  const users = ['C:', 'Users', 'example', 'project'].join('\\');
  const portable = ['C:', 'work', 'my-project'].join('\\');
  const portableOtherDrive = ['D:', 'projects', 'example'].join('\\');
  assert.equal(findMachineSpecificPath(`workspace: ${legacy}`), true);
  assert.equal(findMachineSpecificPath(`workspace: ${legacyNested}`), true);
  assert.equal(findMachineSpecificPath(`workspace: ${users}`), true);
  const posixHome = ['', 'home', 'example', 'project'].join('/');
  assert.equal(findMachineSpecificPath(`workspace: ${posixHome}`), true);
  assert.equal(findMachineSpecificPath(`workspace: ${portable}`), false);
  assert.equal(findMachineSpecificPath(`workspace: ${portableOtherDrive}`), false);
});

test('an installed package is checked against the subset it ships', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'waxwing-release-tree-pkg-'));
  try {
    for (const file of packagedRequired) {
      const target = path.join(root, file);
      fs.mkdirSync(path.dirname(target), {recursive: true});
      fs.writeFileSync(target, '');
    }
    assert.ok(!packagedRequired.includes('desktop/src-tauri/src/tasks.rs'));
    assert.ok(packagedRequired.includes('src/manager.mjs'));
    assert.ok(packagedRequired.includes('src/server.mjs'));
    assert.ok(packagedRequired.includes('src/worker.mjs'));
    const clean = checkReleaseTree({root, releaseFiles: walk(root), packaged: true});
    assert.deepEqual(clean.errors, []);

    fs.writeFileSync(path.join(root, 'server-token'), '');
    const leaked = checkReleaseTree({root, releaseFiles: walk(root), packaged: true});
    assert.ok(leaked.errors.includes('forbidden release path: server-token'));
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});

test('the release tree derives package files from package.json files and exports', () => {
  const root = path.resolve(HERE, '../..');
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const {files, errors} = packageFiles({root});
  assert.deepEqual(errors, []);
  for (const expected of [
    'package.json',
    'bin/waxwing.mjs',
    'src/app.mjs',
    'scripts/package-files.mjs',
    'examples/providers/local-dsh.json',
  ]) {
    assert.ok(files.includes(expected), `package files omit ${expected}`);
    assert.ok(required.includes(expected), `release tree omits ${expected}`);
  }
  for (const target of Object.values(manifest.bin)) {
    assert.ok(files.includes(target), `package files omit bin target ${target}`);
  }
  assert.ok(!files.includes('desktop/src-tauri/src/tasks.rs'));
  assert.ok(!files.includes('prototype/README.md'));
});

test('the release tree requires every desktop Rust module', () => {
  const rustFiles = walk(path.resolve(HERE, '../../desktop/src-tauri/src'))
    .filter(file => file.endsWith('.rs'))
    .map(file => `desktop/src-tauri/src/${file}`);
  assert.ok(rustFiles.includes('desktop/src-tauri/src/contract.rs'));
  assert.ok(rustFiles.length > 2);
  for (const file of rustFiles) {
    assert.ok(required.includes(file), `release tree omits Rust module: ${file}`);
    assert.ok(discoverDesktopSources().includes(file));
  }
  assert.deepEqual(manifestRequired().filter(file => file.startsWith('desktop/')), []);
});

test('npm command entries point at packaged files without path prefixes', () => {
  const packageJson = JSON.parse(
    fs.readFileSync(path.resolve(HERE, '../../package.json'), 'utf8'),
  );
  assert.equal(packageJson.name, '@quanernya/waxwing');
  assert.deepEqual(packageJson.bin, {
    waxwing: 'bin/waxwing.mjs',
    'waxwing-mcp': 'bin/waxwing-mcp.mjs',
  });
  for (const entry of Object.values(packageJson.bin)) {
    assert.ok(!entry.startsWith('./'), `${entry} must not start with ./`);
    assert.ok(fs.statSync(path.resolve(HERE, '../..', entry)).isFile(), `${entry} must exist`);
  }
});
