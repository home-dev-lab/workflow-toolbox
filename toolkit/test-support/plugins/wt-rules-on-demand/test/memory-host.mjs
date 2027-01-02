// The host this plugin's unit tests run on: files in memory, git and child commands answered in process, lock polls
// that take one event-loop turn. Import it FIRST: the plugin's modules keep the operations they find when they load.
// It holds for the whole test file, which node:test runs in a process of its own.
import fs from 'node:fs';
import promises from 'node:fs/promises';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import { join, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { runInNewContext } from 'node:vm';
import { FIRST_FD, MemoryFs, openFlags, writes } from './memory-fs.mjs';

const native = { openSync: fs.openSync, readSync: fs.readSync, closeSync: fs.closeSync, fstatSync: fs.fstatSync, fsyncSync: fs.fsyncSync,
  read: fs.read, close: fs.close, readFileSync: fs.readFileSync, ReadStream: fs.ReadStream, setTimeout: globalThis.setTimeout };
const nextTurn = globalThis.setImmediate;
const turn = () => new Promise((settle) => nextTurn(settle));
const plugin = fileURLToPath(new URL('../', import.meta.url));
const tree = new MemoryFs();

// Operations the plugin and its tests use through both node:fs/promises and the Sync functions.
const SHARED = ['access', 'appendFile', 'chmod', 'copyFile', 'cp', 'link', 'lstat', 'mkdir', 'mkdtemp', 'readFile', 'readdir',
  'readlink', 'realpath', 'rename', 'rm', 'rmdir', 'stat', 'symlink', 'unlink', 'utimes', 'writeFile'];
// Nobody uses these here. Left in place they would reach the disk, so a first use has to name itself.
const UNPROVIDED = ['chown', 'glob', 'lchown', 'lutimes', 'opendir', 'statfs', 'truncate'];
const UNPROVIDED_CALLBACKS = [...SHARED, ...UNPROVIDED, 'createWriteStream', 'exists', 'openAsBlob', 'unwatchFile', 'watch', 'watchFile'];
const refused = (name) => () => { throw new Error(`memory host: ${name} is not provided`); };

class MemoryHandle {
  constructor(fd) { this.fd = fd; }
  async #run(operation) { await turn(); return operation(this.fd); }
  read(buffer, offset, length, position) {
    return this.#run((fd) => ({ bytesRead: tree.read(fd, buffer, offset, length, position), buffer }));
  }
  readFile(options) { return this.#run((fd) => tree.readFile(fd, options)); }
  writeFile(data, options) { return this.#run((fd) => tree.writeFile(fd, data, options)); }
  stat(options) { return this.#run((fd) => tree.fstat(fd, options)); }
  sync() { return this.#run((fd) => tree.fsync(fd)); }
  close() { return this.#run((fd) => tree.close(fd)); }
}

// Node's module loader reads through these too, and then asks the system about the descriptor it was given.
function openSync(file, flags, mode) {
  const source = writes(openFlags(flags)) ? undefined : tree.source(file);
  return source === undefined ? tree.open(file, flags, mode) : native.openSync(source, 'r');
}
const byDescriptor = (inMemory, real) => (fd, ...args) => (fd < FIRST_FD ? real(fd, ...args) : inMemory(fd, ...args));

// The callback form of an operation, settled on a later turn like the real one.
function callback(operation, ...results) {
  nextTurn(() => {
    const done = results.pop();
    let value;
    try { value = operation(); } catch (error) { done(error); return; }
    done(null, value, ...results);
  });
}

function installFiles() {
  for (const name of SHARED) {
    promises[name] = async (...args) => { await turn(); return tree[name](...args); };
    fs[`${name}Sync`] = (...args) => tree[name](...args);
  }
  promises.open = async (...args) => { await turn(); return new MemoryHandle(tree.open(...args)); };
  for (const name of [...UNPROVIDED, 'watch']) promises[name] = refused(`fs.promises.${name}`);
  for (const name of UNPROVIDED) fs[`${name}Sync`] = refused(`fs.${name}Sync`);
  for (const name of UNPROVIDED_CALLBACKS) fs[name] = refused(`fs.${name}`);
}

function installDescriptors() {
  const read = (fd, ...args) => tree.read(fd, ...args), close = (fd) => tree.close(fd);
  const readFile = (file, options) => tree.readFile(file, options);
  Object.assign(fs, {
    openSync, existsSync: (file) => tree.exists(file),
    readSync: byDescriptor(read, native.readSync), closeSync: byDescriptor(close, native.closeSync),
    fstatSync: byDescriptor((fd, options) => tree.fstat(fd, options), native.fstatSync),
    fsyncSync: byDescriptor((fd) => tree.fsync(fd), native.fsyncSync),
    readFileSync: (file, options) => (typeof file === 'number' ? byDescriptor(readFile, native.readFileSync) : readFile)(file, options),
    open: (file, flags, mode, done) => callback(() => tree.open(file, flags, mode), done),
    read: byDescriptor((fd, buffer, offset, length, position, done) => callback(() => read(fd, buffer, offset, length, position), buffer, done), native.read),
    close: byDescriptor((fd, done) => callback(() => close(fd), done), native.close),
    createReadStream: (file, options = {}) => new native.ReadStream(file, { ...(typeof options === 'string' ? { encoding: options } : options),
      fs: { open: fs.open, read: fs.read, close: fs.close, ...options.fs } }),
  });
  fs.realpathSync.native = fs.realpathSync;
}

// Fixtures are no repository: git says so, or names the directory it cannot enter.
function gitRefusal(args) {
  const directory = args[args.indexOf('-C') + 1];
  const stderr = tree.exists(directory) ? 'fatal: not a git repository (or any of the parent directories): .git\n'
    : `fatal: cannot change to '${directory}': No such file or directory\n`;
  return Object.assign(new Error(`Command failed: git ${args.join(' ')}\n${stderr}`), { code: 128, stdout: '', stderr });
}
const execFile = Object.assign(refused('the callback form of execFile'), {
  [promisify.custom]: async (command, args) => {
    await turn();
    if (command !== 'git') throw new Error(`memory host: this test does not provide ${command}`);
    throw gitRefusal(args);
  },
});

// A command-line fake a test wrote in memory, evaluated with the argv and environment its launcher gives it.
function spawn(binary, args, options) {
  const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill() {} });
  const write = (text) => child.stdout.emit('data', String(text));
  nextTurn(() => {
    try {
      const code = tree.readFile(binary, 'utf8').replace(/^#![^\n]*\n/, '');
      runInNewContext(code, { console: { log: (text) => write(`${text}\n`) },
        process: { argv: ['node', binary, ...args], env: options.env, stdout: { write } } });
    } catch (error) { child.emit('error', error); return; }
    child.emit('close', 0);
  });
  return child;
}

// Run `node <plugin script>` in this process, with spawnSync's arguments and a promise of its result.
export function runCommand(command, [entry, ...args], { cwd = process.cwd(), env = process.env } = {}) {
  if (command !== process.execPath || !entry.startsWith(plugin)) throw new Error(`memory host: this test does not provide ${command} ${entry}`);
  return evaluate(entry, args, cwd, env);
}

async function evaluate(entry, args, cwd, env) {
  // Loaded here, after the installation below: script-run brings the plugin's script host with it.
  const { runScript } = await import('./script-run.mjs');
  const previous = process.env;
  process.env = env;
  try {
    return await runScript(pathToFileURL(entry), args, { cwd, env, now: () => new Date(), host: { spawnSync: runCommand } });
  } catch (error) {
    return { status: 1, stdout: '', stderr: String(error?.stack ?? error) };
  } finally { process.env = previous; }
}

// The delays the plugin waits between two looks at a held lock. A test waits for the lock, never for the delay.
const LOCK_POLLS = new Set([20, 50]);
function setTimeout(run, delay, ...args) {
  return LOCK_POLLS.has(delay) ? nextTurn(run, ...args) : native.setTimeout(run, delay, ...args);
}

// Show one checkout file outside the plugin, read-only by construction. An absent one stays absent.
export const mountSource = (url) => tree.mount(url);

installFiles();
installDescriptors();
Object.assign(childProcess, { execFile, spawn, spawnSync: runCommand });
globalThis.setTimeout = setTimeout;
syncBuiltinESMExports();
tree.mount(plugin.endsWith(sep) ? plugin.slice(0, -1) : plugin);
for (const directory of [os.tmpdir(), process.cwd()]) tree.mkdir(join(directory), { recursive: true });
