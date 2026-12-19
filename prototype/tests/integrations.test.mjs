import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {findMachineSpecificPath} from '../../scripts/check-release-tree.mjs';
import {renderMagpiePlugin} from '../../scripts/generate-magpie-plugin.mjs';
import {clientTimeoutMs, operationByName} from '../../src/operations/catalogue.mjs';
import {validateProviderConfig} from '../../src/providers/registry.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const PLUGIN = path.join(ROOT, 'integrations', 'waxwing.agent.js');

test('Magpie agent plugin stays inside the loader sandbox', async () => {
  const source = fs.readFileSync(PLUGIN, 'utf8');
  // Magpie hands the plugin only `console`: no import.meta.url, no process.
  const code = source.replace(/^\s*\/\/.*$/gm, '');
  assert.doesNotMatch(code, /from\s+["']node:/);
  assert.doesNotMatch(code, /import\.meta/);
  assert.doesNotMatch(code, /\bprocess\./);

  const {agent} = await import(pathToFileURL(PLUGIN).href);
  assert.equal(agent.id, 'waxwing');
  assert.equal(agent.name, 'Waxwing');
  assert.equal(agent.dir, '$WAXWING_REPO');
  assert.equal(agent.config, '$WAXWING_PROVIDERS_DIR/magpie.json');
});

test('Magpie generator resolves local paths without leaking them', async () => {
  const dir = path.join(ROOT, 'fixtures', 'waxwing');
  const config = path.join(ROOT, 'fixtures', 'waxwing-data', 'providers', 'magpie.json');
  const source = renderMagpiePlugin({dir, config});

  assert.doesNotMatch(source, /from\s+["']node:/);
  assert.doesNotMatch(source, /import\.meta/);
  assert.doesNotMatch(source, /\bprocess\./);

  const moduleUrl = `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;
  const {agent} = await import(moduleUrl);
  assert.equal(agent.dir, dir);
  assert.equal(agent.config, config);
});

test('integration timeouts cover the maximum wait deadline from the catalogue', () => {
  const wait = operationByName('wait');
  const maxDeadlineMs = clientTimeoutMs('wait', {timeoutSeconds: wait.mcpMaxima.timeoutSeconds});
  const codex = fs.readFileSync(path.join(ROOT, 'integrations', 'codex-config.toml'), 'utf8');
  const match = codex.match(/tool_timeout_sec\s*=\s*(\d+)/);
  assert.ok(match, 'codex-config.toml must declare tool_timeout_sec');
  const timeoutSeconds = Number(match[1]);
  assert.ok(timeoutSeconds * 1000 >= maxDeadlineMs,
    `Codex tool timeout ${timeoutSeconds}s must cover the ${maxDeadlineMs}ms wait deadline`);
  const readme = fs.readFileSync(path.join(ROOT, 'integrations', 'README.md'), 'utf8');
  assert.ok(readme.includes(`tool_timeout_sec = ${timeoutSeconds}`),
    'the Codex README snippet must match codex-config.toml');
  for (const name of ['waxwing-mcp.patch.json', 'dsh-mcp.patch.json']) {
    const patch = JSON.parse(fs.readFileSync(path.join(ROOT, 'integrations', name), 'utf8'));
    const config = patch[0]?.insert?.[0]?.config ?? {};
    assert.ok(config.toolCallTimeoutMs >= maxDeadlineMs,
      `${name} toolCallTimeoutMs must cover the ${maxDeadlineMs}ms wait deadline`);
  }
});

test('provider examples validate and do not shadow built-in providers', () => {
  const dir = path.join(ROOT, 'examples', 'providers');
  const files = fs.readdirSync(dir).filter(name => name.endsWith('.json')).sort();
  assert.ok(files.length > 0);
  for (const file of files) {
    const config = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
    validateProviderConfig(config);
    assert.notEqual(config.name, 'dsh-sdk', `${file} must not reuse the built-in provider name`);
    assert.notEqual(config.name, 'dsh', `${file} must not reuse the built-in provider name`);
    assert.equal(file, `${config.name}.json`, `${file} must match the provider name for the providers directory`);
  }
});

test('release guard rejects machine paths with both slash styles', () => {
  const windowsHome = ['C:', 'Users', 'example', 'waxwing'].join('\\');
  const windowsHomeForward = windowsHome.replaceAll('\\', '/');
  const legacyRoot = ['I:', 'DS_subagent', 'integrations'].join('\\');
  const legacyRootForward = legacyRoot.replaceAll('\\', '/');

  assert.equal(findMachineSpecificPath(windowsHome), true);
  assert.equal(findMachineSpecificPath(windowsHomeForward), true);
  assert.equal(findMachineSpecificPath(legacyRoot), true);
  assert.equal(findMachineSpecificPath(legacyRootForward), true);
  assert.equal(findMachineSpecificPath('/workspace/waxwing'), false);
});
