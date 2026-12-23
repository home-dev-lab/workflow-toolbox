import * as nodeFs from 'node:fs';
import { join } from 'node:path';
import { configDirectory } from '../paths.js';
import { sessionKey } from '../session-key.mjs';
import { scanPlan, scanTranscript, announcement } from './unload-watch-lib.mjs';

const INPUT_CAP = 64 * 1024;
const STATE_CAP = 16 * 1024;
const MAX_FILES = 200;
const MAX_AGE = 7 * 24 * 60 * 60 * 1000;

function hookInput(readInput) {
  const chunks = [], buffer = Buffer.alloc(INPUT_CAP + 1);
  let length = 0;
  for (let count = readInput(buffer); count > 0; count = readInput(buffer)) {
    length += count;
    if (length > INPUT_CAP) throw new Error('Hook input exceeds bound');
    chunks.push(Buffer.from(buffer.subarray(0, count)));
  }
  const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!input || typeof input.session_id !== 'string' || !input.session_id
    || typeof input.transcript_path !== 'string' || !input.transcript_path
    || !['UserPromptSubmit', 'SessionStart', 'PreToolUse'].includes(input.hook_event_name)) {
    throw new Error('Incomplete hook input');
  }
  return input;
}

function readRange(fs, fd, start, length) {
  const buffer = Buffer.alloc(length);
  let count = 0;
  while (count < length) {
    const read = fs.readSync(fd, buffer, count, length - count, start + count);
    if (!read) break;
    count += read;
  }
  return buffer.subarray(0, count);
}

function readState(fs, path) {
  let fd;
  try {
    fd = fs.openSync(path, 'r');
    const size = fs.fstatSync(fd).size;
    if (size > STATE_CAP) throw new Error('State exceeds bound');
    return JSON.parse(readRange(fs, fd, 0, size).toString('utf8'));
  } catch { return null; }
  finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* A bad state file never disables detection. */ }
    }
  }
}

function transcriptState(fs, path, state) {
  const fd = fs.openSync(path, 'r');
  try {
    const plan = scanPlan(fs.fstatSync(fd).size, state);
    if (plan.start > 0) plan.align = readRange(fs, fd, plan.start - 1, 1)[0] !== 10;
    return scanTranscript(readRange(fs, fd, plan.start, plan.length), plan);
  } finally { fs.closeSync(fd); }
}

function pruneState(fs, dir, now) {
  const files = fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isFile());
  if (files.length <= MAX_FILES) return;
  for (const file of files) {
    const path = join(dir, file.name);
    if (Date.parse(now) - fs.statSync(path).mtimeMs > MAX_AGE) fs.unlinkSync(path);
  }
}

function inflightPruneBatch(fs, dir) {
  const files = fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isFile() && entry.name !== '.inflight-prune')
    .sort((a, b) => a.name.localeCompare(b.name));
  const path = join(dir, '.inflight-prune');
  let lastName = '';
  try { lastName = readState(fs, path)?.lastName ?? ''; } catch { /* Start a new sweep if the cursor is unreadable. */ }
  const remaining = files.filter((entry) => entry.name.localeCompare(lastName) > 0);
  return { path, files: (remaining.length ? remaining : files).slice(0, MAX_FILES) };
}

function pruneInflight(io, dir, now) {
  const { fs } = io;
  try {
    const batch = inflightPruneBatch(fs, dir);
    for (const file of batch.files) {
      try {
        const path = join(dir, file.name);
        if (Date.parse(now) - fs.statSync(path).mtimeMs > MAX_AGE) fs.unlinkSync(path);
      } catch { /* A raced or inaccessible file does not stop the remaining batch. */ }
    }
    // A persisted cursor prevents fresh files at the front from starving old sessions.
    saveState(io, batch.path, { lastName: batch.files.at(-1)?.name ?? '' });
  } catch { /* Missing/inaccessible recorder directories are normal. */ }
}

function saveState({ fs, pid }, path, state) {
  const temporary = `${path}.${pid}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(state));
    fs.renameSync(temporary, path);
  } finally {
    try { fs.unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

// Resolve defaults before the runner, preserving property-read order and omitted-field semantics.
function unloadHost({ fs = nodeFs, env = process.env, pid = process.pid,
  readInput = (buffer) => nodeFs.readSync(0, buffer), writeOutput = (text) => nodeFs.writeSync(1, text) } = {}) {
  return { fs, env, pid, readInput, writeOutput };
}

// Omitted fields preserve the command's real filesystem, stdin, stdout, environment and clock.
export function unloadWatchMain(host) {
  const { fs, env, pid, readInput, writeOutput } = unloadHost(host);
  const io = { fs, pid };
  const input = hookInput(readInput);
  const config = configDirectory(env);
  const now = env.WT_ROD_NOW ?? new Date().toISOString();
  if (!config || !Number.isFinite(Date.parse(now))) return;
  const dir = join(config, 'plugins', 'data', 'wt-rules-on-demand', 'unload-watch');
  const session = sessionKey(input.session_id);
  const path = join(dir, `${session}.json`);
  const scanned = transcriptState(fs, input.transcript_path, readState(fs, path));
  const { state, output } = announcement(scanned, input, now);
  try {
    // Announce before committing warnedAt: duplicates are preferable to lost warnings.
    if (output) writeOutput(JSON.stringify(output) + '\n');
    fs.mkdirSync(dir, { recursive: true });
    saveState(io, path, state);
  } finally {
    pruneInflight(io, join(dir, '..', 'inflight'), now);
    try { pruneState(fs, dir, now); } catch { /* Retention cannot consume a warning. */ }
  }
}
