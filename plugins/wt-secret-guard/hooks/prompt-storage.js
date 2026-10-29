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
      cursor += 1; whitespace(); const keys = new Set();
      while (text[cursor] !== '}') {
        const key = string(); keys.add(key.value); ranges.push({ ...key, path: [...path, key.value], isKey: true, keys }); whitespace();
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
    for (let at = range.value.indexOf(raw); at !== -1; at = range.value.indexOf(raw, at + raw.length)) {
      spans.push({ start: offsets[at], end: offsets[at + raw.length], token });
    }
  }
  const merged = [];
  for (const span of spans.sort((left, right) => left.start - right.start || right.end - left.end)) {
    const previous = merged[merged.length - 1];
    if (previous && span.start < previous.end) previous.end = Math.max(previous.end, span.end);
    else merged.push({ ...span });
  }
  return merged;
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
function keySuffix(index) {
  let suffix = '';
  do {
    suffix = KEY_ALPHABET[index % KEY_ALPHABET.length] + suffix;
    index = Math.floor(index / KEY_ALPHABET.length) - 1;
  } while (index >= 0);
  return suffix;
}

function keyUnavailable(source, keys, replacements) {
  const decoded = JSON.parse(`"${source}"`);
  return keys.has(decoded) || replacements.some(({ raw }) => raw && decoded.includes(raw));
}

function uniqueKey(source, spans, keys, replacements) {
  const base = replacedKey(source, spans);
  let candidate = base; let index = 0;
  const first = spans[0];
  const length = byteLength(source.slice(first.start, first.end));
  const tail = base.slice(first.start + paddedKeySpan(source, first).length);
  // Reserve original siblings as well as earlier repairs: each individual write must stay collision-free.
  while (keyUnavailable(candidate, keys, replacements)) {
    const suffix = keySuffix(index++);
    if (suffix.length > length) throw new Error('stored key replacement namespace exhausted');
    candidate = base.slice(0, first.start) + '*'.repeat(length - suffix.length) + suffix + tail;
  }
  keys.add(JSON.parse(`"${candidate}"`));
  return candidate;
}

function locateKeyRange(line, range, replacements, target, lineStart, located) {
  const source = line.slice(range.start, range.end);
  const spans = keySpans(range, source, replacements);
  if (!spans.length) return;
  // One atomic range per key lets collision handling alter only masked bytes, without transient duplicate keys.
  located.push({
    offset: lineStart + byteLength(line.slice(0, range.start)), expected: source,
    replacement: uniqueKey(source, spans, range.keys, replacements), length: byteLength(source),
    recordOffset: lineStart, recordLength: byteLength(line), toolUseId: target?.kind === 'tool-use' ? target.toolUseId : '',
  });
}

function locateInRange(line, range, replacements, target, lineStart, located) {
      const source = line.slice(range.start, range.end);
      for (const { raw, token } of replacements) {
        const escaped = JSON.stringify(raw).slice(1, -1);
        for (let index = source.indexOf(escaped); index !== -1; index = source.indexOf(escaped, index + escaped.length)) {
          const length = byteLength(escaped);
          const encoded = JSON.stringify(token).slice(1, -1);
          // Escaped and padded by bytes; a token too long for the span is replaced by asterisks, never skipped.
          const replacement = byteLength(encoded) <= length ? encoded + '*'.repeat(length - byteLength(encoded)) : '*'.repeat(length);
          located.push({
            offset: lineStart + byteLength(line.slice(0, range.start + index)), expected: escaped, replacement, length,
            recordOffset: lineStart, recordLength: byteLength(line), toolUseId: target?.kind === 'tool-use' ? target.toolUseId : '',
          });
        }
      }
}
