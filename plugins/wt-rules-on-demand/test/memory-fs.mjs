// A small in-memory file system for this plugin's unit tests: the operations its hooks, scripts and tests use, no more.
// Paths are the host's own (node:path), so the same case runs on Linux, macOS and Windows. A mounted checkout path is
// read from disk at its first use, like a module source, and is never written back.
import fs from 'node:fs';
import os from 'node:os';
import { basename, dirname, join, parse, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const native = { readdirSync: fs.readdirSync, readFileSync: fs.readFileSync, statSync: fs.statSync };
const { O_RDONLY, O_WRONLY, O_RDWR, O_CREAT, O_EXCL, O_TRUNC, O_APPEND, O_NOFOLLOW = 0, S_IFDIR, S_IFREG, S_IFLNK } = fs.constants;
const CREATE = O_CREAT | O_TRUNC, APPEND = O_CREAT | O_APPEND;
const FLAGS = { r: O_RDONLY, 'r+': O_RDWR, w: CREATE | O_WRONLY, wx: CREATE | O_WRONLY | O_EXCL, 'w+': CREATE | O_RDWR,
  'wx+': CREATE | O_RDWR | O_EXCL, a: APPEND | O_WRONLY, ax: APPEND | O_WRONLY | O_EXCL, 'a+': APPEND | O_RDWR };
const TYPES = { dir: S_IFDIR, file: S_IFREG, link: S_IFLNK };
const TEXT = { EACCES: 'permission denied', EBADF: 'bad file descriptor', EEXIST: 'file already exists',
  EINVAL: 'invalid argument', EISDIR: 'illegal operation on a directory', ELOOP: 'too many symbolic links encountered',
  ENOENT: 'no such file or directory', ENOTDIR: 'not a directory', ENOTEMPTY: 'directory not empty' };
const WINDOWS = process.platform === 'win32';
const ENFORCED = !WINDOWS && process.getuid?.() !== 0;
const LINK_HOPS = 40;
// Descriptors below this one belong to the process: a caller passes them to the real functions.
export const FIRST_FD = 1_000_000;

export function fsError(code, syscall, path, dest) {
  const where = (path === undefined ? '' : ` '${path}'`) + (dest === undefined ? '' : ` -> '${dest}'`);
  return Object.assign(new Error(`${code}: ${TEXT[code]}, ${syscall}${where}`), { errno: -os.constants.errno[code], code, syscall,
    ...(path === undefined ? {} : { path }), ...(dest === undefined ? {} : { dest }) });
}

export function openFlags(flags) {
  const bits = typeof flags === 'number' ? flags : FLAGS[flags ?? 'r'];
  if (bits === undefined) throw new Error(`memory fs: flag ${flags} is not provided`);
  return bits;
}
export const writes = (bits) => (bits & (O_WRONLY | O_RDWR | O_CREAT | O_TRUNC | O_APPEND)) !== 0;

const named = (file) => (file instanceof URL ? fileURLToPath(file) : String(file));
const encodingOf = (options) => (typeof options === 'string' ? options : options?.encoding);
const bytes = (data, encoding) => (typeof data === 'string' ? Buffer.from(data, encoding ?? 'utf8')
  : Buffer.from(new Uint8Array(data.buffer, data.byteOffset, data.byteLength)));
// A Date is recognised by shape: a case may have replaced the global class since the value was made.
const nanoseconds = (time) => (typeof time === 'object' ? BigInt(time.getTime()) * 1_000_000n
  : BigInt(Math.round(Number(time) * 1e6)) * 1_000n);

class Kind {
  #kind;
  constructor(kind) { this.#kind = kind; }
  isFile() { return this.#kind === 'file'; }
  isDirectory() { return this.#kind === 'dir'; }
  isSymbolicLink() { return this.#kind === 'link'; }
}

function entryOf(parentPath, name, kind) {
  return Object.assign(new Kind(kind), { name, parentPath });
}

function statsOf(node, size, bigint) {
  const count = bigint ? BigInt : Number;
  const stats = new Kind(node.kind);
  const numbers = { dev: 1, ino: node.ino, mode: TYPES[node.kind] | node.mode, nlink: node.nlink,
    uid: process.getuid?.() ?? 0, rdev: 0, size, blocks: Math.ceil(size / 512) };
  for (const [name, value] of Object.entries(numbers)) stats[name] = count(value);
  for (const [name, ns] of Object.entries(node.times)) {
    const ms = Number(ns / 1_000n) / 1_000;
    stats[`${name}Ms`] = bigint ? ns / 1_000_000n : ms;
    if (bigint) stats[`${name}Ns`] = ns;
    stats[name] = new Date(Math.trunc(ms));
  }
  return stats;
}

export class MemoryFs {
  #roots = new Map();
  #open = new Map();
  #fd = FIRST_FD;
  #ino = 1_000;
  #names = 0;
  #last = { ms: -1, step: 0 };

  // Two writes in the same millisecond stay distinguishable, as on a real disk, even under a frozen Date.
  #stamp() {
    const ms = Date.now();
    this.#last = { ms, step: ms === this.#last.ms ? (this.#last.step + 1) % 1_000 : 0 };
    return BigInt(ms) * 1_000_000n + BigInt(this.#last.step) * 1_000n;
  }

  #make(kind, mode, content = {}, now = this.#stamp()) {
    return { kind, mode: mode & 0o777, ino: this.#ino++, nlink: 1, times: { atime: now, mtime: now, ctime: now, birthtime: now }, ...content };
  }

  #touch(node) { node.times.mtime = node.times.ctime = this.#stamp(); }

  #sourceNode(path, isDirectory) {
    return isDirectory ? this.#make('dir', 0o755, { entries: new Map(), source: path }, 0n)
      : this.#make('file', 0o644, { source: path }, 0n);
  }

  #children(node) {
    const { source } = node;
    if (source === undefined) return node.entries;
    node.source = undefined;
    for (const entry of native.readdirSync(source, { withFileTypes: true })) {
      node.entries.set(entry.name, this.#sourceNode(join(source, entry.name), entry.isDirectory()));
    }
    return node.entries;
  }

  #content(node) {
    node.data ??= native.readFileSync(node.source);
    return node.data;
  }

  #allow(node, bit, syscall, path) {
    if (ENFORCED && !(node.mode & bit)) throw fsError('EACCES', syscall, path);
  }

  #enter(node, syscall, path) {
    if (!node) throw fsError('ENOENT', syscall, path);
    if (node.kind !== 'dir') throw fsError(WINDOWS ? 'ENOENT' : 'ENOTDIR', syscall, path);
    this.#allow(node, 0o100, syscall, path);
    return this.#children(node);
  }

  #root(root) {
    if (!this.#roots.has(root)) this.#roots.set(root, this.#make('dir', 0o755, { entries: new Map() }, 0n));
    return this.#roots.get(root);
  }

  // One pass from the drive root: the place the path names, or where its first link leads.
  #descend(path, syscall, label, follow) {
    const { root } = parse(path);
    const parts = path.slice(root.length).split(sep).filter(Boolean);
    let node = this.#root(root), parent = null, at = root;
    for (const [index, name] of parts.entries()) {
      const child = this.#enter(node, syscall, label).get(name), last = index === parts.length - 1;
      if (child?.kind === 'link' && (follow || !last)) return { redirect: resolve(at, child.target, ...parts.slice(index + 1)) };
      parent = node; node = child; at = join(at, name);
    }
    return { parent, node, path: at };
  }

  #walk(file, syscall, follow = true) {
    const label = named(file);
    let path = resolve(label);
    for (let hop = 0; hop <= LINK_HOPS; hop++) {
      const found = this.#descend(path, syscall, label, follow);
      if (found.redirect === undefined) return found;
      path = found.redirect;
    }
    throw fsError('ELOOP', syscall, label);
  }

  #existing(file, syscall, follow) {
    const at = this.#walk(file, syscall, follow);
    if (!at.node) throw fsError('ENOENT', syscall, named(file));
    return at;
  }

  #attach(at, node, syscall) {
    this.#allow(at.parent, 0o200, syscall, at.path);
    this.#children(at.parent).set(basename(at.path), node);
    this.#touch(at.parent);
  }

  #detach(at, syscall) {
    this.#allow(at.parent, 0o200, syscall, at.path);
    this.#children(at.parent).delete(basename(at.path));
    at.node.nlink--;
    this.#touch(at.parent);
  }

  // Show one checkout file or directory at its own path. An absent one stays absent.
  mount(file) {
    const path = named(file), info = native.statSync(path, { throwIfNoEntry: false });
    if (!info) return;
    this.mkdir(dirname(path), { recursive: true });
    const at = this.#walk(path, 'mount');
    if (!at.node) this.#attach(at, this.#sourceNode(path, info.isDirectory()), 'mount');
  }

  // The disk path behind an unchanged checkout file, for the module loader, which needs a real descriptor.
  source(file) {
    try {
      const { node } = this.#walk(file, 'open');
      return node?.kind === 'file' ? node.source : undefined;
    } catch { return undefined; }
  }

  #admit(node, bits, path) {
    if (!node && !(bits & O_CREAT)) throw fsError('ENOENT', 'open', path);
    if (!node) return;
    if (bits & O_CREAT && bits & O_EXCL) throw fsError('EEXIST', 'open', path);
    if (node.kind === 'link') throw fsError('ELOOP', 'open', path);
    if (node.kind === 'dir' && writes(bits)) throw fsError('EISDIR', 'open', path);
    this.#allow(node, bits & (O_WRONLY | O_RDWR) ? 0o200 : 0o400, 'open', path);
  }

  open(file, flags, mode = 0o666) {
    const bits = openFlags(flags), at = this.#walk(file, 'open', !(bits & (O_EXCL | O_NOFOLLOW)));
    this.#admit(at.node, bits, named(file));
    const node = at.node ?? this.#make('file', mode & ~0o022, { data: Buffer.alloc(0) });
    if (!at.node) this.#attach(at, node, 'open');
    else if (bits & O_TRUNC) this.#replace(node, Buffer.alloc(0));
    this.#open.set(this.#fd, { node, append: (bits & O_APPEND) !== 0, position: 0 });
    return this.#fd++;
  }

  #handle(fd, syscall) {
    const handle = this.#open.get(fd);
    if (!handle) throw fsError('EBADF', syscall);
    return handle;
  }

  #replace(node, data) {
    node.data = data;
    node.source = undefined;
    this.#touch(node);
  }

  close(fd) { this.#handle(fd, 'close'); this.#open.delete(fd); }
  fsync(fd) { this.#handle(fd, 'fsync'); }
  fstat(fd, options) { return this.#stats(this.#handle(fd, 'fstat').node, options); }

  read(fd, buffer, offset, length, position) {
    const handle = this.#handle(fd, 'read');
    if (handle.node.kind === 'dir') throw fsError('EISDIR', 'read');
    const at = offset ?? 0, content = this.#content(handle.node);
    const follows = Number(position ?? -1) < 0;
    const start = Math.min(follows ? handle.position : Number(position), content.length);
    const count = content.copy(buffer, at, start, start + (length ?? buffer.byteLength - at));
    if (follows) handle.position = start + count;
    return count;
  }

  #write(fd, data) {
    const handle = this.#handle(fd, 'write'), content = this.#content(handle.node);
    const start = handle.append ? content.length : handle.position;
    const gap = Buffer.alloc(Math.max(0, start - content.length));
    this.#replace(handle.node, Buffer.concat([content.subarray(0, start), gap, data, content.subarray(start + data.length)]));
    handle.position = start + data.length;
  }

  writeFile(file, data, options) {
    const fd = typeof file === 'number' ? file : this.open(file, options?.flag ?? 'w', options?.mode);
    try { this.#write(fd, bytes(data, encodingOf(options))); }
    finally { if (fd !== file) this.close(fd); }
  }

  appendFile(file, data, options) {
    this.writeFile(file, data, { encoding: encodingOf(options), mode: options?.mode, flag: 'a' });
  }

  readFile(file, options) {
    const fd = typeof file === 'number' ? file : this.open(file, options?.flag ?? 'r');
    try {
      const { node, position } = this.#handle(fd, 'read');
      if (node.kind === 'dir') throw fsError('EISDIR', 'read');
      const data = Buffer.from(this.#content(node).subarray(position)), encoding = encodingOf(options);
      return encoding ? data.toString(encoding) : data;
    } finally { if (fd !== file) this.close(fd); }
  }

  #stats(node, options) {
    const size = node.kind === 'file' ? this.#content(node).length : (node.target?.length ?? 4096);
    return statsOf(node, size, options?.bigint === true);
  }

  #statAt(file, options, syscall, follow) {
    try { return this.#stats(this.#existing(file, syscall, follow).node, options); }
    catch (error) {
      if (options?.throwIfNoEntry === false && ['ENOENT', 'ENOTDIR'].includes(error.code)) return undefined;
      throw error;
    }
  }

  stat(file, options) { return this.#statAt(file, options, 'stat', true); }
  lstat(file, options) { return this.#statAt(file, options, 'lstat', false); }

  exists(file) {
    try { return this.#walk(file, 'access').node !== undefined; } catch { return false; }
  }

  access(file, mode = 0) {
    const { node } = this.#existing(file, 'access', true);
    if (mode) this.#allow(node, mode << 6, 'access', named(file));
  }

  realpath(file) { return this.#existing(file, 'realpath', true).path; }

  readlink(file) {
    const { node } = this.#existing(file, 'readlink', false);
    if (node.kind !== 'link') throw fsError('EINVAL', 'readlink', named(file));
    return node.target;
  }

  readdir(file, options) {
    if (options?.recursive) throw new Error('memory fs: a recursive listing is not provided');
    const path = named(file), { node } = this.#existing(file, 'scandir', true);
    if (node.kind !== 'dir') throw fsError('ENOTDIR', 'scandir', path);
    this.#allow(node, 0o400, 'scandir', path);
    const children = [...this.#children(node)].sort(([a], [b]) => (a < b ? -1 : 1));
    return children.map(([name, child]) => (options?.withFileTypes ? entryOf(path, name, child.kind) : name));
  }

  mkdir(file, options) {
    if (options?.recursive) return this.#mkdirAll(resolve(named(file)), 'EEXIST');
    const at = this.#walk(file, 'mkdir', false);
    if (at.node) throw fsError('EEXIST', 'mkdir', named(file));
    this.#attach(at, this.#make('dir', 0o755, { entries: new Map() }), 'mkdir');
    return undefined;
  }

  // The first directory created, or nothing. `occupied` is the error when a file already stands there.
  #mkdirAll(path, occupied) {
    const { node } = this.exists(path) ? this.#walk(path, 'mkdir') : {};
    if (node?.kind === 'dir') return undefined;
    if (node) throw fsError(occupied, 'mkdir', path);
    const first = this.#mkdirAll(dirname(path), 'ENOTDIR');
    this.mkdir(path);
    return first ?? path;
  }

  mkdtemp(prefix) {
    const path = `${prefix}${String(++this.#names).padStart(6, '0')}`;
    this.mkdir(path);
    return path;
  }

  rm(file, options) {
    if (options?.force && !this.#present(file)) return;
    const at = this.#existing(file, 'rm', false);
    if (at.node.kind === 'dir' && !options?.recursive) {
      throw Object.assign(new Error(`Path is a directory: rm returned EISDIR (is a directory) ${named(file)}`), { code: 'ERR_FS_EISDIR' });
    }
    this.#detach(at, 'rm');
  }

  // Whether something, a dangling link included, stands at this path. A missing parent is an absence, not an error.
  #present(file) { return this.lstat(file, { throwIfNoEntry: false }) !== undefined; }

  rmdir(file) {
    const at = this.#existing(file, 'rmdir', false);
    if (at.node.kind !== 'dir') throw fsError('ENOTDIR', 'rmdir', named(file));
    if (this.#children(at.node).size) throw fsError('ENOTEMPTY', 'rmdir', named(file));
    this.#detach(at, 'rmdir');
  }

  unlink(file) {
    const at = this.#existing(file, 'unlink', false);
    if (at.node.kind === 'dir') throw fsError('EISDIR', 'unlink', named(file));
    this.#detach(at, 'unlink');
  }

  // Why the destination of a rename cannot be replaced, or nothing.
  #renameRefusal(from, to) {
    const moved = from.node.kind === 'dir';
    if (moved && to.path.startsWith(from.path + sep)) return 'EINVAL';
    if (!to.node) return undefined;
    if (moved !== (to.node.kind === 'dir')) return moved ? 'ENOTDIR' : 'EISDIR';
    return moved && this.#children(to.node).size ? 'ENOTEMPTY' : undefined;
  }

  rename(file, target) {
    const from = this.#existing(file, 'rename', false), to = this.#walk(target, 'rename', false);
    if (from.node === to.node) return;
    const refusal = this.#renameRefusal(from, to);
    if (refusal) throw fsError(refusal, 'rename', named(file), named(target));
    if (to.node) this.#detach(to, 'rename');
    this.#attach(to, from.node, 'rename');
    this.#detach(from, 'rename');
    from.node.nlink++;
  }

  #vacant(file, target, syscall) {
    const at = this.#walk(target, syscall, false);
    if (at.node) throw fsError('EEXIST', syscall, named(file), named(target));
    return at;
  }

  link(file, target) {
    const { node } = this.#existing(file, 'link', false);
    this.#attach(this.#vacant(file, target, 'link'), node, 'link');
    node.nlink++;
  }

  symlink(target, file) {
    this.#attach(this.#vacant(target, file, 'symlink'), this.#make('link', 0o777, { target: named(target) }), 'symlink');
  }

  chmod(file, mode) {
    const { node } = this.#existing(file, 'chmod', true);
    node.mode = mode & 0o777;
    node.times.ctime = this.#stamp();
  }

  utimes(file, atime, mtime) {
    const { times } = this.#existing(file, 'utime', true).node;
    Object.assign(times, { atime: nanoseconds(atime), mtime: nanoseconds(mtime), ctime: this.#stamp() });
  }

  copyFile(file, target, mode = 0) {
    this.writeFile(target, this.readFile(file), { flag: mode & fs.constants.COPYFILE_EXCL ? 'wx' : 'w', mode: this.stat(file).mode });
  }

  cp(file, target, options) {
    const from = named(file), to = named(target);
    const { node } = this.#existing(from, 'cp', options?.dereference === true);
    if (node.kind === 'link') return this.symlink(resolve(dirname(from), node.target), to);
    if (node.kind === 'file') return this.#copyInto(from, to);
    if (!options?.recursive) throw Object.assign(new Error(`Recursive option not enabled, cannot copy a directory: ${from}`), { code: 'ERR_FS_EISDIR' });
    this.mkdir(to, { recursive: true });
    for (const name of this.readdir(from)) this.cp(join(from, name), join(to, name), options);
    return undefined;
  }

  // cp, unlike copyFile, creates the missing parent directories.
  #copyInto(from, to) {
    this.mkdir(dirname(resolve(to)), { recursive: true });
    this.copyFile(from, to);
  }
}
