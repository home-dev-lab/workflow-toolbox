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
const never = () => false

// The last `size` bytes of previous + part, always a buffer the caller's read buffer cannot overwrite.
function lastBytes(previous, part, size = WINDOW) {
  if (part.length >= size) return Buffer.from(part.subarray(part.length - size))
  const joined = Buffer.concat([previous, part])
  return joined.length > size ? joined.subarray(joined.length - size) : joined
}

const RETURN = 13
const decode = (bytes) => bytes.toString('utf8', 0, bytes[bytes.length - 1] === RETURN ? bytes.length - 1 : bytes.length)

// Without a needle every line is wanted: accept() alone decides.
function pieceMatches(line, piece) {
  if (!line.needle || piece.indexOf(line.needle) >= 0) return true
  if (!line.edge.length) return false
  return Buffer.concat([line.edge, piece.subarray(0, line.needle.length - 1)]).indexOf(line.needle) >= 0
}

// A line that continues into the next chunk: keep its bytes (it may match later) and the needle-length
// edge so a needle split across the chunk boundary is still found.
function holdPiece(line, piece) {
  line.matched ||= pieceMatches(line, piece)
  line.parts.push(Buffer.from(piece))
  if (line.needle) line.edge = lastBytes(line.edge, piece, line.needle.length - 1)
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

// Reads and scans the next chunk; true when the read found the end of the file.
function step(scan, buffer, { io, fd, end }) {
  const count = io.read(fd, buffer, 0, Math.min(buffer.length, end - scan.position), scan.position)
  if (count <= 0) return true
  advance(scan, buffer.subarray(0, count))
  return false
}

function newScan({ needle, onLine, accept = acceptAny, start = 0, recent = EMPTY }) {
  const line = { needle: needle && Buffer.from(needle), onLine, accept, parts: [], edge: EMPTY, matched: false }
  return { line, position: start, committedEnd: start, window: recent, rolling: recent, head: EMPTY }
}

/**
 * Scan [start, end) of an open descriptor. onLine receives every newline-terminated line that contains
 * the needle (null: every line) and is accepted by accept(bytes), in file order, as it is found (nothing
 * is accumulated). expired() is asked before each chunk: true ends the scan there, before `end`. Returns:
 * - committedEnd: the offset just after the last newline in range (start when the range holds none);
 * - end: the offset the scan reached;
 * - tail: the unterminated last line when it is wanted, else null (never passed to onLine);
 * - window: the WINDOW bytes ending at committedEnd, seeded by `recent` (the bytes ending at start);
 * - head: the bytes of the range that lie before absolute offset WINDOW;
 * - ended: true when a read found the end of the file.
 */
export function scanRange({ io = transcriptIo, fd, end = Infinity, chunkSize = DEFAULT_CHUNK, expired = never, ...wanted }) {
  const scan = newScan(wanted)
  const buffer = Buffer.allocUnsafe(chunkSize)
  let ended = false
  while (!ended && scan.position < end && !expired()) ended = step(scan, buffer, { io, fd, end })
  return { committedEnd: scan.committedEnd, end: scan.position, tail: lastLine(scan.line), window: scan.window, head: scan.head, ended }
}

// Whole-file form used by the plain analysis: the unterminated last line is reported through onLine too,
// but only when the end was reached. Returns whether it was; false means expired() stopped the scan.
export function scanFile(file, needle, { io = streamIo, chunkSize, onLine, accept, expired }) {
  const fd = io.open(file)
  try {
    const { tail, ended } = scanRange({ io, fd, needle, chunkSize, onLine, accept, expired })
    if (tail !== null && ended) onLine(tail)
    return ended
  } finally { io.close(fd) }
}
