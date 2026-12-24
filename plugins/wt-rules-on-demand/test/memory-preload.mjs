import { beforeEach } from 'node:test';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { installMemoryFilesystem, memoryFilesystem } from '../../../toolkit/test-support/lot-memory-fs.mjs';

beforeEach((t) => {
  const restore = installMemoryFilesystem(memoryFilesystem());
  const timeout = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) => ms === 50
    ? setImmediate(callback, ...args) : timeout(callback, ms, ...args));
  t.mock.method(childProcess, 'execFile', (...args) => {
    const callback = args.at(-1);
    callback(Object.assign(new Error('fixture: not a git repository'), { code: 128 }), '', '');
  });
  syncBuiltinESMExports();
  t.after(restore);
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
});
