import { test } from 'node:test';
import assert from 'node:assert/strict';
import { memoryFilesystem } from './lot-memory-fs.mjs';

test('memory filesystem renames through parent aliases and removes dangling links themselves', () => {
  const files = memoryFilesystem();
  files.mkdirSync('/tmp/physical');
  files.symlinkSync('/tmp/physical', '/tmp/alias', 'dir');
  files.writeFileSync('/tmp/alias/before', 'bytes');
  files.renameSync('/tmp/alias/before', '/tmp/alias/after');
  assert.equal(files.readFileSync('/tmp/physical/after', 'utf8'), 'bytes');
  files.symlinkSync('/tmp/missing', '/tmp/physical/link');
  files.rmSync('/tmp/physical/link');
  assert.deepEqual(files.readdirSync('/tmp/physical'), ['after']);
});

test('memory filesystem keeps identity across hard links and changes identity on replacement', () => {
  const files = memoryFilesystem();
  files.writeFileSync('/tmp/original', 'bytes');
  files.linkSync('/tmp/original', '/tmp/link');
  const before = files.statSync('/tmp/original').ino;
  assert.equal(files.statSync('/tmp/link').ino, before);
  files.renameSync('/tmp/original', '/tmp/moved');
  files.writeFileSync('/tmp/original', 'replacement');
  assert.notEqual(files.statSync('/tmp/original').ino, before);
  assert.equal(files.readFileSync('/tmp/link', 'utf8'), 'bytes');
});

test('the volume holds the OS temporary directory wherever the run puts it', () => {
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = '/var/gate-run/tmp';
  try {
    const files = memoryFilesystem();
    assert.equal(files.existsSync('/var/gate-run/tmp'), process.platform !== 'win32');
  } finally {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
  }
});
