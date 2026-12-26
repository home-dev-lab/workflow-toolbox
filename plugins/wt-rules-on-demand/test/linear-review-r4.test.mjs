import { test } from 'node:test';
import assert from 'node:assert/strict';
import { safeRegex } from '../hooks/evidence.js';
import { toolInputVerdict, correlateTurn } from '../hooks/declarative-checks.js';

// The matcher's work count is deterministic, so these cases run in-process. The real-CPU backstop and the
// timing worker are measured on a real worker thread in linear-review-r4.integration.test.mjs.
function measured(source, flags, subject, operation) {
  const regex = safeRegex('review', source, flags, { capture: operation !== 'test' });
  try {
    const value = operation.startsWith('test') ? regex.test(subject)
      : operation === 'exec' ? regex.exec(subject)
        : [...regex.matchAll(subject)];
    return { value, steps: regex.steps };
  } catch (error) { return { error: error.message, steps: regex.steps }; }
}

const workLimit = (operation) => operation.startsWith('test') ? 8000001 : 600001;
function assertLinearOutcome(result, source, operation, length) {
  const label = `${operation} /${source}/`;
  assert.ok(Number.isInteger(result.steps) && result.steps > 0, `${label}: missing work count ${result.steps}`);
  if (result.error) {
    assert.match(result.error, /regex.*budget.*unresolved/i);
    assert.equal(result.steps, workLimit(operation), `${label}: budget must be visible at exhaustion`);
  } else {
    assert.ok(result.steps <= 64 * length * source.length, `${label}: ${result.steps} steps exceed linear bound`);
    assert.equal(operation.startsWith('test') ? result.value : result.value?.length ?? 0, operation.startsWith('test') ? false : 0);
  }
}

test('all accepted modes have bounded steps or a visible work budget', () => {
  const subject = 'a'.repeat(16384);
  for (const [source, operation] of [
    ['(?:[a]{1024}){4}b', 'test'],
    ['(?:[a]{1024}){4}(b)', 'exec'],
    ['(?:[a]{1024}){4}(b)', 'test-capture'],
    ['(?=b(?:[a]{1024}){4})', 'test'],
    ['(?:[a]{1024}){4}(b)', 'matchAll'],
  ]) {
    const result = measured(source, '', subject, operation);
    assertLinearOutcome(result, source, operation, subject.length);
  }
});

test('worst admitted test and lookaround forms expose bounded work at 16,384 units', (t) => {
  for (const source of ['(?:[a]{1024}){4}b', '(?=b(?:[a]{1024}){4})', '(?<=(?:[a]{1024}){4})b']) {
    const result = measured(source, '', 'a'.repeat(16384), 'test');
    t.diagnostic(JSON.stringify({ source, units: 16384, steps: result.steps, outcome: result.error ?? result.value }));
    assertLinearOutcome(result, source, 'test', 16384);
  }
});

test('ambiguous alternation work grows linearly below the budget', () => {
  const source = '(?:a|aa)+b';
  const small = measured(source, '', 'a'.repeat(1024), 'test');
  const large = measured(source, '', 'a'.repeat(2048), 'test');
  for (const result of [small, large]) {
    assert.equal(result.error, undefined, result.error);
    assert.equal(result.value, false);
    assert.ok(result.steps > 0, `missing work count: ${result.steps}`);
  }
  assert.ok(large.steps <= 2 * small.steps + 64 * source.length,
    `${large.steps} steps at 2n exceed twice ${small.steps} steps at n`);
});

test('work count survives capture and iteration exhaustion and resets on the next call', () => {
  const regex = safeRegex('steps', '(?:[a]{1024}){4}(b)', '', { capture: true });
  assert.throws(() => regex.exec('a'.repeat(16384)), /regex work budget exceeded; verdict unresolved/);
  assert.equal(regex.steps, 600001, 'capture failure must publish consumed steps');
  assert.throws(() => [...regex.matchAll('a'.repeat(16384))], /regex iteration work budget exceeded; verdict unresolved/);
  assert.equal(regex.steps, 600001, 'iteration failure must publish consumed steps');
  assert.equal(regex.test('b'), false);
  assert.ok(regex.steps < 100, `next call retained exhausted count: ${regex.steps}`);
});

test('long literal-headed alternation on 16,384 shell units does not exhaust membership budget', () => {
  const heads = Array.from({ length: 30 }, (_, i) => `\\bcommand${String(i).padStart(2, '0')}\\s+--option\\b[^\\n]*--since`);
  // One literal-free branch keeps the literal prefilter out, so the stress still reaches the VM.
  const source = `(?:\\bgit\\s+log\\b[^\\n]*--since|PIPESTATUS|\\bgrep\\s+-[a-zA-Z]*c\\b|[Z]+\\d|${heads.join('|')})`;
  const subject = 'A=1 x; '.repeat(2341).slice(0, 16384);
  const result = measured(source, '', subject, 'test');
  assert.equal(result.error, undefined, result.error);
  assert.equal(result.value, false);
  assert.ok(result.steps > 1000000, `synthetic real-rule shape only consumed ${result.steps} steps`);
  assert.ok(result.steps <= 64 * subject.length * source.length, `${result.steps} steps exceed linear bound`);
});

test('eight thousand assertions do not overflow capture closure or escape a verdict', () => {
  const source = '^'.repeat(8000) + '(b)';
  const result = measured(source, '', 'b', 'exec');
  assert.equal(result.error, undefined, `capture exec: ${result.error}`);
  assert.deepEqual([result.value.index, result.value[0], result.value[1]], [0, 'b', 'b']);
  const compliance = { tool: safeRegex('test', '^Write$'), matchBlock: safeRegex('test', source, '', { capture: true }), required: [], inputField: 'content' };
  assert.equal(toolInputVerdict(compliance, { tool: 'Write', input: { content: 'b' } }).verdict, 'followed');
});

test('unicode non-boundary visits the position inside an astral character', () => {
  for (const source of [String.raw`\B`, String.raw`(\B)`, String.raw`(?=\B)`]) {
    const native = new RegExp(source, 'u').exec('a😀b');
    const linear = safeRegex('unicode', source, 'u', { capture: true });
    assert.equal(linear.test('a😀b'), true, `${source}: test`);
    assert.deepEqual([linear.exec('a😀b')?.index, linear.exec('a😀b')?.[0]], [native.index, native[0]], `${source}: exec`);
  }
});

test('membership matcher refuses stateful g and y flags at compile', () => {
  for (const flags of ['g', 'y']) assert.throws(() => safeRegex('stateful', '(?=.)(?:(?:a|)(?:|b))*', flags), /stateful.*capture mode/i);
  assert.doesNotThrow(() => safeRegex('stateful', '(a)', 'g', { capture: true }));
});

test('unicode source surrogate escapes join into one code point, including quantified and class forms', () => {
  for (const [source, subject] of [
    [String.raw`^\uD83D\uDE00$`, '😀'],
    [String.raw`^\uD83D\uDE00+$`, '😀😀'],
    [String.raw`^[\uD83D\uDE00]+$`, '😀😀'],
  ]) {
    const expected = new RegExp(source, 'u');
    assert.equal(safeRegex('unicode', source, 'u').test(subject), expected.test(subject), source);
    const actual = safeRegex('unicode', source, 'u', { capture: true }).exec(subject);
    assert.deepEqual([actual?.index, actual?.[0]], [expected.exec(subject)?.index, expected.exec(subject)?.[0]], source);
  }
});

test('matcher failures in correlation remain unresolved with their reason', () => {
  const error = { test() { throw new RangeError('matcher failed'); }, lastIndex: 0 };
  const verdicts = correlateTurn({ tool: error }, [{ kind: 'use', id: 'one', name: 'Write' }, { kind: 'turn' }]);
  assert.deepEqual(verdicts, [{ id: 'one', verdict: 'unresolved', detail: 'matcher failed' }]);
});
