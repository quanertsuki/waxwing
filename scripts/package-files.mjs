// Expand package.json `files`, `bin`, and `exports` into the exact relative
// paths the package publishes. One expansion serves the release tree check,
// the desktop backend resources, and the package smoke test so none of them
// maintains its own list.
import fs from 'node:fs';
import path from 'node:path';

function walk(directory, prefix = '') {
  const files = [];
  for (const entry of fs.readdirSync(directory, {withFileTypes: true})) {
    const relative = path.posix.join(prefix, entry.name);
    if (entry.isDirectory()) files.push(...walk(path.join(directory, entry.name), relative));
    else if (entry.isFile()) files.push(relative);
  }
  return files;
}

function normalize(entry) {
  return entry.replaceAll('\\', '/').replace(/^\.\//, '');
}

function globRegExp(pattern) {
  const source = pattern
    .split('/')
    .map(segment => segment === '**'
      ? '.*'
      : segment.split('*').map(part => part.replace(/[.+^${}()|[\]\\]/g, '\\$&')).join('[^/]*'))
    .join('/');
  return new RegExp(`^${source}$`);
}

function filesUnder(root, directory) {
  const absolute = path.join(root, directory);
  if (!fs.existsSync(absolute)) return null;
  const stat = fs.statSync(absolute);
  if (stat.isFile()) return [directory];
  if (!stat.isDirectory()) return [];
  return walk(absolute).map(file => path.posix.join(directory, file));
}

function addPattern(root, rawEntry, files, errors, missingLabel) {
  const entry = normalize(rawEntry);
  if (!entry) return;
  if (entry.endsWith('/')) {
    const directory = entry.slice(0, -1);
    const matched = filesUnder(root, directory);
    if (matched === null) {
      errors.push(`missing packaged ${missingLabel}: ${entry}`);
      return;
    }
    for (const file of matched) files.add(file);
    return;
  }
  if (entry.includes('*')) {
    const wildcard = entry.search(/[*?]/);
    const slash = entry.lastIndexOf('/', wildcard);
    const base = slash < 0 ? '' : entry.slice(0, slash);
    const candidates = filesUnder(root, base);
    if (candidates === null) return;
    const regex = globRegExp(entry);
    for (const file of candidates) {
      if (regex.test(file)) files.add(file);
    }
    return;
  }
  files.add(entry);
  if (!fs.existsSync(path.join(root, entry))) {
    errors.push(`missing packaged ${missingLabel}: ${entry}`);
  }
}

function removePattern(rawEntry, files) {
  const entry = normalize(rawEntry);
  if (!entry) return;
  if (entry.endsWith('/')) {
    const prefix = entry.slice(0, -1);
    for (const file of [...files]) {
      if (file === prefix || file.startsWith(`${prefix}/`)) files.delete(file);
    }
    return;
  }
  if (entry.includes('*')) {
    const regex = globRegExp(entry);
    for (const file of [...files]) {
      if (regex.test(file)) files.delete(file);
    }
    return;
  }
  files.delete(entry);
}

function exportTargets(exportsField, targets = []) {
  if (typeof exportsField === 'string') {
    if (exportsField.startsWith('./')) targets.push(exportsField);
    return targets;
  }
  if (Array.isArray(exportsField)) {
    for (const item of exportsField) exportTargets(item, targets);
    return targets;
  }
  if (exportsField && typeof exportsField === 'object') {
    for (const value of Object.values(exportsField)) exportTargets(value, targets);
  }
  return targets;
}

/**
 * Expand one manifest into the relative files it must publish. Literal files
 * and exported targets are reported when missing; directory and glob entries
 * contribute the files currently on disk.
 */
export function packageFiles({root, packageJson} = {}) {
  const manifest = packageJson
    ?? JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const files = new Set();
  const errors = [];
  const entries = Array.isArray(manifest.files) ? manifest.files : [];
  for (const entry of entries) {
    if (typeof entry !== 'string' || entry.startsWith('!')) continue;
    addPattern(root, entry, files, errors, 'file');
  }
  for (const entry of entries) {
    if (typeof entry === 'string' && entry.startsWith('!')) removePattern(entry.slice(1), files);
  }
  for (const target of Object.values(manifest.bin ?? {})) {
    if (typeof target === 'string') addPattern(root, target, files, errors, 'bin entry');
  }
  for (const target of exportTargets(manifest.exports)) {
    addPattern(root, target, files, errors, 'export');
  }
  addPattern(root, 'package.json', files, errors, 'file');
  return {files: [...files].sort(), errors};
}
