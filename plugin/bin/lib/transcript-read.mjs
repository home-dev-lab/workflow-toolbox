import { closeSync, fstatSync, openSync, readSync } from 'node:fs'

// Four UTF-8 bytes suffice for any UTF-16 code unit retained by String.slice.
export function readTranscriptTail(file, characters) {
  const fd = openSync(file, 'r')
  try {
    const size = fstatSync(fd).size
    const length = Math.min(size, characters * 4)
    const buffer = Buffer.alloc(length)
    let offset = 0
    while (offset < length) {
      const count = readSync(fd, buffer, offset, length - offset, size - length + offset)
      if (!count) break
      offset += count
    }
    return buffer.toString('utf8', 0, offset).slice(-characters)
  } finally { closeSync(fd) }
}

// Retain only the current record, never the transcript. Decode after assembling a
// line so multi-byte characters split between reads keep their original spelling.
export function* transcriptLines(file, chunkSize = 256 * 1024) {
  const fd = openSync(file, 'r')
  try {
    const buffer = Buffer.alloc(chunkSize)
    let position = 0
    let parts = []
    for (;;) {
      const count = readSync(fd, buffer, 0, buffer.length, position)
      if (!count) break
      position += count
      let start = 0
      for (let end = buffer.indexOf(10); end >= 0 && end < count; end = buffer.indexOf(10, start)) {
        const piece = buffer.subarray(start, end)
        yield (parts.length ? Buffer.concat([...parts, piece]) : piece).toString('utf8')
        parts = []
        start = end + 1
      }
      if (start < count) parts.push(Buffer.from(buffer.subarray(start, count)))
    }
    yield Buffer.concat(parts).toString('utf8')
  } finally { closeSync(fd) }
}

// Keep the injected text-reader seam for existing callers without allocating a
// second, whole-transcript array of lines.
export function* textLines(text) {
  let start = 0
  for (let end = text.indexOf('\n'); end >= 0; end = text.indexOf('\n', start)) {
    yield text.slice(start, end)
    start = end + 1
  }
  yield text.slice(start)
}
