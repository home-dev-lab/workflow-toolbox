import { createRequire, syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { dirname, resolve, sep } from 'node:path';
import { Volume, createFsFromVolume } from 'memfs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const fs = createRequire(import.meta.url)('node:fs');
const native = { ...fs };
const nativePromises = { ...fs.promises };
const source = (file) => typeof file !== 'number' && resolve(String(file)).startsWith(root + sep);

/** Seed checked-in inputs before testing; every subsequent filesystem operation is in memory. */
export function memoryFilesystem() {
  const memory = createFsFromVolume(new Volume());
  const copy = (file) => {
    const info = native.lstatSync(file);
    if (info.isSymbolicLink()) return;
    if (info.isDirectory()) {
      memory.mkdirSync(file, { recursive: true });
      for (const name of native.readdirSync(file)) copy(resolve(file, name));
    } else memory.writeFileSync(file, native.readFileSync(file));
  };
  for (const name of ['plugin', 'plugins/wt-rules-on-demand']) copy(resolve(root, name));
  memory.mkdirSync(resolve(root, 'toolkit'), { recursive: true });
  memory.mkdirSync('/tmp', { recursive: true });
  // macOS gates run with their own TMPDIR: fixtures make their directories under os.tmpdir(), wherever it is.
  memory.mkdirSync(tmpdir(), { recursive: true });
  // A fixture interpreter is metadata, never the executable on this machine.
  memory.mkdirSync(dirname(process.execPath), { recursive: true });
  memory.writeFileSync(process.execPath, 'fixture interpreter');
  memory.chmodSync(process.execPath, 0o755);
  const rename = memory.renameSync;
  memory.renameSync = (from, to) => rename(resolve(memory.realpathSync(dirname(String(from))), String(from).split(sep).at(-1)),
    resolve(memory.realpathSync(dirname(String(to))), String(to).split(sep).at(-1)));
  const remove = memory.rmSync;
  memory.rmSync = (file, options) => {
    if (memory.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) return memory.unlinkSync(file);
    return remove(file, options);
  };
  memory.promises.rm = async (file, options) => memory.rmSync(file, options);
  return memory;
}

export function installMemoryFilesystem(memory) {
  const restore = [];
  for (const [name, value] of Object.entries(memory)) {
    if (typeof value !== 'function' || typeof native[name] !== 'function') continue;
    const replacement = (...args) => {
      // Module loaders read their source through Node's fs too; source is not test state.
      if (name === 'readFileSync' && source(args[0]) && !memory.existsSync(args[0])) return native[name](...args);
      return value(...args);
    };
    Object.assign(replacement, value);
    fs[name] = replacement;
    restore.push(() => { fs[name] = native[name]; });
  }
  for (const [name, value] of Object.entries(memory.promises)) {
    if (typeof value !== 'function') continue;
    fs.promises[name] = value.bind(memory.promises);
    restore.push(() => { fs.promises[name] = nativePromises[name]; });
  }
  syncBuiltinESMExports();
  return () => { for (const undo of restore.reverse()) undo(); syncBuiltinESMExports(); };
}
