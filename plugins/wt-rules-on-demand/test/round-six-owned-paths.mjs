import assert from 'node:assert/strict';
import fs from 'node:fs';
import promises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { isAbsolute, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export function assertOwned(root, path) {
  const suffix = relative(root, path instanceof URL ? fileURLToPath(path) : path);
  assert.ok(suffix !== '..' && !suffix.startsWith(`..${sep}`) && !isAbsolute(suffix),
    `write must stay below the case temporary directory: ${path}`);
  return path;
}

// Node loads a module through fs.openSync with a read flag: only an open that can write is a write.
function opensForReading(name, flags) {
  if (!name.startsWith('open')) return false;
  const { O_WRONLY, O_RDWR, O_CREAT, O_TRUNC, O_APPEND } = fs.constants;
  if (typeof flags === 'number') return (flags & (O_WRONLY | O_RDWR | O_CREAT | O_TRUNC | O_APPEND)) === 0;
  return flags === undefined || flags === null || ['r', 'rs', 'sr'].includes(flags);
}

function guardMethod(t, target, name, root, indexes) {
  const original = target[name];
  t.mock.method(target, name, function (...args) {
    if (!opensForReading(name, args[1])) for (const index of indexes) {
      if (typeof args[index] !== 'number') assertOwned(root, args[index]);
    }
    return Reflect.apply(original, this, args);
  });
}

// Guard before the operation, including writes initiated inside production code.
// Fixture symlinks point only inside root; numeric descriptors come from guarded opens.
export function guardOwnedWrites(t, root) {
  const operations = ['mkdir', 'writeFile', 'appendFile', 'rm', 'unlink', 'utimes', 'open'];
  for (const name of operations) {
    guardMethod(t, promises, name, root, [0]);
    guardMethod(t, fs, `${name}Sync`, root, [0]);
  }
  for (const name of ['rename', 'link', 'symlink']) {
    guardMethod(t, promises, name, root, [0, 1]);
    guardMethod(t, fs, `${name}Sync`, root, [0, 1]);
  }
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
}
