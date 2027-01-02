// Pure parser/planner: compute equal-length byte replacements separately from host writes.
function byteLength(value) { return new TextEncoder().encode(value).length; }

function jsonStringRanges(text) {
  const ranges = []; let cursor = 0;
  const whitespace = () => { while (/\s/.test(text[cursor] ?? '')) cursor += 1; };
  const string = () => {
    const parsed = parseString(text, cursor);
    cursor = parsed.end + 1; return parsed;
  };
  const value = (path) => {
    whitespace();
    if (text[cursor] === '"') { const range = string(); ranges.push({ ...range, path }); return; }
    if (text[cursor] === '{') { object(path); return; }
    if (text[cursor] === '[') { array(path); return; }
    const start = cursor;
    while (cursor < text.length && !/[\s,\]}]/.test(text[cursor])) cursor += 1;
    if (start === cursor) throw new Error('invalid JSON value');
  };
  const object = (path) => {
      cursor += 1; whitespace(); const keys = new Set(); const repairedKeys = new Map();
      while (text[cursor] !== '}') {
        const key = string(); keys.add(key.value); ranges.push({ ...key, path: [...path, key.value], isKey: true, keys, repairedKeys }); whitespace();
        if (text[cursor++] !== ':') throw new Error('invalid JSON object');
        value([...path, key.value]); whitespace();
        if (text[cursor] !== ',') break;
        cursor += 1; whitespace();
      }
      if (text[cursor++] !== '}') throw new Error('invalid JSON object');
  };
  const array = (path) => {
      cursor += 1; whitespace(); let index = 0;
      while (text[cursor] !== ']') {
        value([...path, index]); index += 1; whitespace();
        if (text[cursor] !== ',') break;
        cursor += 1; whitespace();
      }
      if (text[cursor++] !== ']') throw new Error('invalid JSON array');
  };
  value([]); whitespace();
  if (cursor !== text.length) throw new Error('trailing JSON content');
  return ranges;
}

function parseString(text, start) {
  let cursor = start + 1;
  while (cursor < text.length) {
    if (text[cursor] === '\\') cursor += 2;
    else if (text[cursor++] === '"') return { start: start + 1, end: cursor - 1, value: JSON.parse(text.slice(start, cursor)) };
  }
  throw new Error('unterminated JSON string');
}

export function locateReplacements(text, replacements, target) {
  const located = [];
  let lineStart = 0;
  for (const lineWithReturn of text.split('\n')) {
    const line = lineWithReturn.endsWith('\r') ? lineWithReturn.slice(0, -1) : lineWithReturn;
    if (!line) { lineStart += byteLength(lineWithReturn) + 1; continue; }
    const record = JSON.parse(line);
    for (const range of jsonStringRanges(line)) {
      if (!eligibleRange(range, record, target)) continue;
      if (range.isKey) locateKeyRange(line, range, replacements, target, lineStart, located);
      else locateInRange(line, range, replacements, target, lineStart, located);
    }
    lineStart += byteLength(lineWithReturn) + 1;
  }
  return located;
}

function eligibleRange(range, record, target) {
  let eligible = promptRange(range, record, target);
  if (target?.kind === 'tool-use') {
    for (let depth = 0; depth < range.path.length; depth += 1) {
      const candidate = range.path.slice(0, depth).reduce((value, key) => value?.[key], record);
      if (candidate?.type === 'tool_use' && candidate.id === target.toolUseId && range.path[depth] === 'input'
        && (!range.isKey || depth + 1 < range.path.length)) eligible = true;
    }
  }
  return eligible;
}

function promptRange(range, record, target) {
  if (range.isKey && range.path.length === 1) return false;
  const queueTarget = target === 'queue' && record.type === 'queue-operation';
  return target === 'history' ? range.path[0] === 'display' || range.path[0] === 'pastedContents' : queueTarget && range.path[0] === 'content';
}

// Map decoded UTF-16 boundaries back to the original JSON spelling, including \u escapes.
function encodedKeyOffsets(source) {
  const offsets = [];
  for (let cursor = 0; cursor < source.length;) {
    offsets.push(cursor);
    cursor += source[cursor] === '\\' ? (source[cursor + 1] === 'u' ? 6 : 2) : 1;
  }
  offsets.push(source.length);
  return offsets;
}

function keySpans(range, source, replacements) {
  const offsets = encodedKeyOffsets(source);
  const spans = [];
  for (const { raw, token } of replacements) {
    if (!raw) continue;
    for (let at = range.value.indexOf(raw); at !== -1; at = range.value.indexOf(raw, at + 1)) {
      if (!keyOccurrence(range.value, raw, at)) continue;
      const start = splitsSurrogate(range.value, at) ? at - 1 : at;
      const end = at + raw.length;
      spans.push({ start: offsets[start], end: offsets[splitsSurrogate(range.value, end) ? end + 1 : end], token });
    }
  }
  return mergeSpans(spans);
}

function mergeSpans(spans) {
  const merged = [];
  for (const span of spans.sort((left, right) => left.start - right.start || right.end - left.end)) {
    const previous = merged[merged.length - 1];
    if (previous && span.start < previous.end) previous.end = Math.max(previous.end, span.end);
    else merged.push({ ...span });
  }
  return merged;
}

function splitsSurrogate(value, at) {
  return /[\uD800-\uDBFF]/.test(value[at - 1] ?? '') && /[\uDC00-\uDFFF]/.test(value[at] ?? '');
}

// Match outbound-tools' short-held-value boundary: an embedded identifier fragment is not a secret occurrence.
function keyOccurrence(value, raw, at) {
  return raw.length >= 6 || (!/[A-Za-z0-9]/.test(value[at - 1] ?? '') && !/[A-Za-z0-9]/.test(value[at + raw.length] ?? ''));
}

function paddedKeySpan(source, span) {
  const length = byteLength(source.slice(span.start, span.end));
  const encoded = JSON.stringify(span.token).slice(1, -1);
  return byteLength(encoded) <= length ? encoded + '*'.repeat(length - byteLength(encoded)) : '*'.repeat(length);
}

function replacedKey(source, spans) {
  let result = ''; let cursor = 0;
  for (const span of spans) {
    result += source.slice(cursor, span.start) + paddedKeySpan(source, span);
    cursor = span.end;
  }
  return result + source.slice(cursor);
}

const KEY_ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ!#$%&()*+,-./:;<=>?@[]^_`{|}~';
const KEY_FILLERS = '*' + KEY_ALPHABET.replace(/[0-9*]/g, '') + '0123456789';
const KEY_RECOVERY_LIMIT = 4096;
function keySuffix(index) {
  let suffix = '';
  do {
    suffix = KEY_ALPHABET[index % KEY_ALPHABET.length] + suffix;
    index = Math.floor(index / KEY_ALPHABET.length) - 1;
  } while (index >= 0);
  return suffix;
}

function keyUnavailable(source, keys, replacements, repairedBytes) {
  const decoded = JSON.parse(`"${source}"`);
  return keys.has(decoded) || replacements.some(({ raw }) => raw && unsafeKeyOccurrence(source, decoded, raw, repairedBytes));
}

function unsafeKeyOccurrence(source, value, raw, repairedBytes) {
  const offsets = encodedKeyOffsets(source);
  for (let at = value.indexOf(raw); at !== -1; at = value.indexOf(raw, at + 1)) {
    if (keyOccurrence(value, raw, at)) return true;
    const start = byteLength(source.slice(0, offsets[at]));
    const end = byteLength(source.slice(0, offsets[at + raw.length]));
    // Only untouched identifier fragments are exempt; generated text must not introduce any raw value.
    if (repairedBytes.some((span) => start < span.end && end > span.start)) return true;
  }
  return false;
}

function uniqueKey(source, spans, keys, replacements) {
  const repairedBytes = spans.map((span) => ({ start: byteLength(source.slice(0, span.start)), end: byteLength(source.slice(0, span.end)) }));
  const base = replacedKey(source, spans);
  if (!keyUnavailable(base, keys, replacements, repairedBytes)) return reserveKey(base, keys);
  // One normal candidate plus at most 4096 recovery candidates, independent of span byte length.
  for (let index = 0; index < KEY_RECOVERY_LIMIT; index += 1) {
    const candidate = recoveryKey(source, spans, index);
    if (candidate !== undefined && !keyUnavailable(candidate, keys, replacements, repairedBytes)) return reserveKey(candidate, keys);
  }
  throw new Error('stored key replacement namespace exhausted');
}

function reserveKey(candidate, keys) {
  keys.add(JSON.parse(`"${candidate}"`));
  return candidate;
}

function recoveryKey(source, spans, index) {
  const filler = KEY_FILLERS[index % KEY_FILLERS.length];
  // Rebuild EVERY span: no unchanged token tail can retain a held value.
  const masked = spans.map((span) => ({ ...span, token: filler.repeat(byteLength(source.slice(span.start, span.end))) }));
  const base = replacedKey(source, masked);
  const first = spans[0];
  const length = byteLength(source.slice(first.start, first.end));
  const suffix = keySuffix(Math.floor(index / KEY_FILLERS.length));
  if (suffix.length > length) return undefined;
  return base.slice(0, first.start) + filler.repeat(length - suffix.length) + suffix + base.slice(first.start + length);
}

function locateKeyRange(line, range, replacements, target, lineStart, located) {
  // Canonical spelling gives every duplicate decoded key the same repair, even across different escapes.
  const source = JSON.stringify(range.value).slice(1, -1);
  const spans = keySpans(range, source, replacements);
  if (!spans.length) return;
  let replacement = range.repairedKeys.get(range.value);
  if (replacement === undefined) {
    replacement = uniqueKey(source, spans, range.keys, replacements);
    range.repairedKeys.set(range.value, replacement);
  }
  const expected = line.slice(range.start - 1, range.end + 1);
  replacement = `"${replacement}"`;
  // Extra escape bytes become JSON whitespace OUTSIDE the key, preserving both bytes and duplicate semantics.
  replacement += ' '.repeat(byteLength(expected) - byteLength(replacement));
  // One atomic quoted-key range preserves valid JSON after each individual write.
  located.push({
    offset: lineStart + byteLength(line.slice(0, range.start - 1)), expected,
    replacement, length: byteLength(expected),
    recordOffset: lineStart, recordLength: byteLength(line), toolUseId: target?.kind === 'tool-use' ? target.toolUseId : '',
  });
}

function safeValueReplacement(escaped, token, replacements) {
  const length = byteLength(escaped);
  const candidate = paddedKeySpan(escaped, { start: 0, end: escaped.length, token });
  const unsafe = (value) => replacements.some(({ raw }) => raw && value.includes(raw));
  if (!unsafe(JSON.parse(`"${candidate}"`))) return candidate;
  for (const filler of KEY_ALPHABET) {
    const mask = filler.repeat(length);
    if (!unsafe(mask)) return mask;
  }
  throw new Error('stored value replacement namespace exhausted');
}

function locateInRange(line, range, replacements, target, lineStart, located) {
  const source = line.slice(range.start, range.end);
  for (const span of valueSpans(source, replacements)) {
    const escaped = source.slice(span.start, span.end);
    const length = byteLength(escaped);
    // Merge overlapping occurrences into one write so later expected-byte checks remain valid.
    const replacement = safeValueReplacement(escaped, span.token, replacements);
    located.push({
      offset: lineStart + byteLength(line.slice(0, range.start + span.start)), expected: escaped, replacement, length,
      recordOffset: lineStart, recordLength: byteLength(line), toolUseId: target?.kind === 'tool-use' ? target.toolUseId : '',
    });
  }
}

function valueSpans(source, replacements) {
  const spans = [];
  for (const { raw, token } of replacements) {
    if (!raw) continue;
    const escaped = JSON.stringify(raw).slice(1, -1);
    for (let index = source.indexOf(escaped); index !== -1; index = source.indexOf(escaped, index + 1)) {
      spans.push({ start: index, end: index + escaped.length, token });
    }
  }
  return mergeSpans(spans);
}
