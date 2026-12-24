// Data lives only in a fresh volume. Checkout reads are limited to executable sources and fixtures.
import { beforeEach } from 'node:test';
import fs from 'node:fs';
import promises from 'node:fs/promises';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { runInNewContext } from 'node:vm';
import os from 'node:os';

const require = createRequire(new URL('../../../toolkit/package.json', import.meta.url));
const { Volume, createFsFromVolume } = require('memfs');
const checkout = fileURLToPath(new URL('../../../', import.meta.url));
const nativeRead = fs.readFileSync.bind(fs);
const nativeAsyncRead = promises.readFile.bind(promises);
const nativeRealpath = fs.realpathSync.bind(fs);
const sourceIo = Object.fromEntries(['openSync', 'readSync', 'closeSync', 'fstatSync'].map((name) => [name, fs[name]]));
const NativeReadStream = fs.ReadStream;
function readSource(file, ...args) {
  const previous = Object.fromEntries(Object.keys(sourceIo).map((name) => [name, fs[name]]));
  Object.assign(fs, sourceIo);
  try { return nativeRead(file, ...args); }
  finally { Object.assign(fs, previous); }
}
const sourcePath = (file) => {
  const name = file instanceof URL ? fileURLToPath(file) : String(file);
  return !memoryFs.existsSync(file) && resolve(name).startsWith(checkout) && /\.(?:mjs|js|ts|json)$/.test(name);
};

export let memoryFs;
function fixtureProcess(binary, args, options) {
  const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill() {} });
  const output = (stream) => (text) => child[stream].emit('data', String(text));
  queueMicrotask(() => {
    try {
      const code = memoryFs.readFileSync(binary, 'utf8').replace(/^#![^\n]*\n/, '');
      const process = { argv: ['node', binary, ...args], env: options.env, stdout: { write: output('stdout') } };
      runInNewContext(code, { process, console: { log: (text) => output('stdout')(text + '\n') } });
      child.emit('close', 0);
    } catch (error) { child.emit('error', error); }
  });
  return child;
}
beforeEach((t) => {
  memoryFs = createFsFromVolume(new Volume());
  t.mock.method(os, 'tmpdir', () => '/tmp');
  t.mock.method(os, 'homedir', () => '/fixture-home');
  for (const name of Object.keys(memoryFs)) {
    if (!/^[a-z]/.test(name) || typeof memoryFs[name] !== 'function' || typeof fs[name] !== 'function') continue;
    t.mock.method(fs, name, memoryFs[name].bind(memoryFs));
  }
  for (const name of Object.keys(memoryFs.promises)) {
    if (typeof memoryFs.promises[name] !== 'function' || typeof promises[name] !== 'function') continue;
    t.mock.method(promises, name, memoryFs.promises[name].bind(memoryFs.promises));
  }
  t.mock.method(fs, 'readFileSync', (file, ...args) => sourcePath(file)
    ? readSource(file, ...args) : memoryFs.readFileSync(file, ...args));
  t.mock.method(promises, 'readFile', (file, ...args) => sourcePath(file)
    ? nativeAsyncRead(file, ...args) : memoryFs.promises.readFile(file, ...args));
  t.mock.method(fs, 'realpathSync', (file, ...args) => resolve(String(file)).startsWith(checkout)
    ? nativeRealpath(file, ...args) : memoryFs.realpathSync(file, ...args));
  memoryFs.mkdirSync('/tmp', { recursive: true });
  t.mock.method(fs, 'createReadStream', (file, options = {}) => new NativeReadStream(file, {
    ...options, fs: { open: memoryFs.open, read: memoryFs.read, close: memoryFs.close, ...options.fs },
  }));
  t.mock.method(childProcess, 'spawn', fixtureProcess);
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
});
