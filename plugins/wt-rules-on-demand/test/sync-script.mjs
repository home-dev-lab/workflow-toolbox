import fs from 'node:fs';
import { privateModuleCli } from '../../../toolkit/packages/build/test/helpers/private-adopt-cli.ts';
import { cleanEnv } from './clean-env.mjs';
import * as events from 'node:events';
import { runScript } from './script-run.mjs';

class Immediate {
  constructor(value, error) {
    this.value = value; this.error = error;
    if (typeof value === 'function') {
      this.value = undefined;
      value((v) => {
        if (v instanceof Immediate) { this.value = v.value; this.error = v.error; }
        else this.value = v;
      }, (e) => { this.error = e; });
    } else if (value instanceof Immediate) { this.value = value.value; this.error = value.error; }
  }
  then(success, failure) {
    try {
      if (this.error) return failure ? new Immediate(failure(this.error)) : this;
      return new Immediate(success ? success(this.value) : this.value);
    } catch (error) { return new Immediate(undefined, error); }
  }
  catch(failure) { return this.then(undefined, failure); }
  static resolve(value) { return value instanceof Immediate ? value : new Immediate(value); }
  static reject(error) { return new Immediate(undefined, error); }
  static all(values) {
    const result = [];
    for (const value of values) {
      const current = Immediate.resolve(value);
      if (current.error) return current;
      result.push(current.value);
    }
    return new Immediate(result);
  }
}

function promiseFiles() {
  const files = Object.fromEntries(Object.keys(fs.promises).filter((name) => typeof fs[`${name}Sync`] === 'function').map((name) => [name, (...args) => {
    try { return new Immediate(fs[`${name}Sync`](...args)); }
    catch (error) { return new Immediate(undefined, error); }
  }]));
  files.open = (...args) => {
    try { return new Immediate(fileHandle(fs.openSync(...args))); }
    catch (error) { return Immediate.reject(error); }
  };
  return files;
}

function fileHandle(fd) {
  const wrap = (body) => (...args) => {
    try { return new Immediate(body(...args)); }
    catch (error) { return Immediate.reject(error); }
  };
  return { close: wrap(() => fs.closeSync(fd)), sync: wrap(() => fs.fsyncSync(fd)),
    stat: wrap(() => fs.fstatSync(fd)), writeFile: wrap((...args) => fs.writeFileSync(fd, ...args)),
    readFile: wrap((...args) => fs.readFileSync(fd, ...args)),
    read: wrap((buffer, offset, length, position) => ({ buffer, bytesRead: fs.readSync(fd, buffer, offset, length, position) })) };
}

export function spawnSync(command, args, options = {}) {
  const env = cleanEnv({ HOME: '/tmp', CLAUDE_CONFIG_DIR: '/tmp/config', ...options.env });
  return privateModuleCli(command, args, { operator: true, crash: true, env, promise: Immediate, cwd: options.cwd ?? '/tmp',
    modules: { 'node:fs/promises': promiseFiles(), 'node:child_process': { spawnSync }, 'node:readline': { createInterface: lineReader }, 'node:events': events,
      'node:os': { homedir: () => env.HOME, tmpdir: () => '/tmp', hostname: () => 'fixture-host' } } });
}

export async function runCommand(command, [entry, ...args], options = {}) {
  if (command !== process.execPath) throw new Error('unexpected executable');
  const env = cleanEnv({ HOME: '/tmp', CLAUDE_CONFIG_DIR: '/tmp/config', ...options.env });
  return runScript(new URL(`file://${entry}`), args, { cwd: options.cwd ?? '/tmp', env,
    now: () => new Date(Date.now()), host: { spawnSync: (file, argv) => spawnSync(file, argv, options),
      scanOptions: () => ({ migrationDateOf: async () => null, lastChangeOf: async () => null }) } });
}

function lineReader({ input }) {
  const lines = fs.readFileSync(input.path, 'utf8').split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  let index = 0;
  input.destroy();
  return { close() {}, on() {}, [Symbol.asyncIterator]() { return this; },
    next: () => new Immediate(index < lines.length ? { value: lines[index++], done: false } : { done: true }),
    return: () => new Immediate({ done: true }) };
}
