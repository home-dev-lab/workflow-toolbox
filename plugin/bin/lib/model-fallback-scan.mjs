// Byte-level scan of a transcript for the lines that contain a needle. Only matching lines are
// decoded; the rest of the file is searched with Buffer.indexOf on raw bytes. An ASCII needle found
// in a line's UTF-8 bytes is the same test as String.includes on the decoded line: ASCII bytes are
// never part of a multi-byte sequence, so decoding neither creates nor removes them.
import { streamIo, transcriptIo } from './host/model-fallback-cache-files.mjs'

export const WINDOW = 4096
const DEFAULT_CHUNK = 256 * 1024
const NEWLINE = 10
const EMPTY = Buffer.alloc(0)
const acceptAny = () => true

// The last `size` bytes of previous + part, always a buffer the caller's read buffer cannot overwrite.
function lastBytes(previous, part, size = WINDOW) {
  if (part.length >= size) return Buffer.from(part.subarray(part.length - size))
  const joined = Buffer.concat([previous, part])
  return joined.length > size ? joined.subarray(joined.length - size) : joined
}

const RETURN = 13
const decode = (bytes) => bytes.toString('utf8', 0, bytes[bytes.length - 1] === RETURN ? bytes.length - 1 : bytes.length)

function pieceMatches(line, piece) {
  if (piece.indexOf(line.needle) >= 0) return true
  if (!line.edge.length) return false
  return Buffer.concat([line.edge, piece.subarray(0, line.needle.length - 1)]).indexOf(line.needle) >= 0
}

// A line that continues into the next chunk: keep its bytes (it may match later) and the needle-length
// edge so a needle split across the chunk boundary is still found.
function holdPiece(line, piece) {
  line.matched ||= pieceMatches(line, piece)
  line.parts.push(Buffer.from(piece))
  line.edge = lastBytes(line.edge, piece, line.needle.length - 1)
}

// accept() sees the raw bytes of a whole line, so a line it refuses is neither decoded nor parsed.
function deliver(line, bytes) {
  if (line.accept(bytes)) line.onLine(decode(bytes))
}

function finishLine(line, piece) {
  if (line.matched || pieceMatches(line, piece)) deliver(line, line.parts.length ? Buffer.concat([...line.parts, piece]) : piece)
  line.parts = []
  line.edge = EMPTY
  line.matched = false
}

function scanChunk(line, chunk) {
  let start = 0
  let lastNewline = -1
  for (let newline = chunk.indexOf(NEWLINE); newline >= 0; newline = chunk.indexOf(NEWLINE, start)) {
    finishLine(line, chunk.subarray(start, newline))
    lastNewline = newline
    start = newline + 1
  }
  if (start < chunk.length) holdPiece(line, chunk.subarray(start))
  return lastNewline
}

function collectHead(head, chunk, position) {
  return position < WINDOW ? Buffer.concat([head, chunk.subarray(0, WINDOW - position)]) : head
}

function advance(scan, chunk) {
  const lastNewline = scanChunk(scan.line, chunk)
  scan.head = collectHead(scan.head, chunk, scan.position)
  if (lastNewline >= 0) {
    scan.committedEnd = scan.position + lastNewline + 1
    scan.window = lastBytes(scan.rolling, chunk.subarray(0, lastNewline + 1))
  }
  scan.rolling = lastBytes(scan.rolling, chunk)
  scan.position += chunk.length
}

function lastLine(line) {
  if (!line.parts.length || !line.matched) return null
  const bytes = Buffer.concat(line.parts)
  return line.accept(bytes) ? decode(bytes) : null
}

// A bounded scan stops at softEnd, but never before its first newline: a call always makes progress.
const wants = (scan, { start, end, softEnd }) => scan.position < end && (scan.position < softEnd || scan.committedEnd === start)

// Reads and scans the next chunk, up to softEnd exactly; true when the read found the end of the file.
function step(scan, buffer, { io, fd, end, softEnd }) {
  const limit = scan.position < softEnd ? Math.min(end, softEnd) : end
  const count = io.read(fd, buffer, 0, Math.min(buffer.length, limit - scan.position), scan.position)
  if (count <= 0) return true
  advance(scan, buffer.subarray(0, count))
  return false
}

/**
 * Scan [start, end) of an open descriptor. onLine receives every newline-terminated line containing
 * the needle and accepted by accept(bytes), in file order, as it is found (nothing is accumulated).
 * softEnd bounds the bytes read to softEnd - start, or to the chunk that ends the first line when it is longer; the scan then ends before `end`. Returns:
 * - committedEnd: the offset just after the last newline in range (start when the range holds none);
 * - tail: the unterminated last line when it contains the needle, else null (never passed to onLine);
 * - window: the WINDOW bytes ending at committedEnd, seeded by `recent` (the bytes ending at start);
 * - head: the bytes of the range that lie before absolute offset WINDOW;
 * - ended: true when a read found the end of the file.
 */
export function scanRange({ io = transcriptIo, fd, needle, start = 0, end = Infinity, softEnd = end, chunkSize = DEFAULT_CHUNK, onLine, accept = acceptAny, recent = EMPTY }) {
  const line = { needle: Buffer.from(needle), onLine, accept, parts: [], edge: EMPTY, matched: false }
  const scan = { line, position: start, committedEnd: start, window: recent, rolling: recent, head: EMPTY }
  const buffer = Buffer.allocUnsafe(chunkSize)
  const range = { io, fd, start, end, softEnd }
  let ended = false
  while (!ended && wants(scan, range)) ended = step(scan, buffer, range)
  return { committedEnd: scan.committedEnd, end: scan.position, tail: lastLine(line), window: scan.window, head: scan.head, ended }
}

// Whole-file form used by the plain analysis: the unterminated last line is reported through onLine
// too. maxBytes bounds it as softEnd does; the line cut by that bound is not reported, a last line that
// ends exactly there is. Returns whether the file was read to its end.
export function scanFile(file, needle, { io = streamIo, chunkSize, onLine, accept, maxBytes = Infinity }) {
  const fd = io.open(file)
  try {
    const { tail, ended, end } = scanRange({ io, fd, needle, chunkSize, onLine, accept, softEnd: maxBytes })
    const complete = ended || io.read(fd, Buffer.alloc(1), 0, 1, end) <= 0
    if (tail !== null && complete) onLine(tail)
    return complete
  } finally { io.close(fd) }
}
