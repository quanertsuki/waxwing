// Deprecated 0.1 compatibility entry point. The HTTP gateway lives in
// src/server.mjs. Retained through 0.3.x and removed in 0.4.0.
import path from 'node:path';
import {fileURLToPath} from 'node:url';

export * from '../src/server.mjs';
import {start} from '../src/server.mjs';

const selfPath = path.resolve(fileURLToPath(import.meta.url));
const entryPath = process.argv[1] === undefined ? undefined : path.resolve(process.argv[1]);
const isMain = entryPath !== undefined && (process.platform === 'win32'
  ? selfPath.toLowerCase() === entryPath.toLowerCase()
  : selfPath === entryPath);
if (isMain) {
  start().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
