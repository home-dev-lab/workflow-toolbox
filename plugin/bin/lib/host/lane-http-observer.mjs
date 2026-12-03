// Passive HTTP/1.1 framing. Payloads are discarded; the original TCP pipes forward every byte.
export function responseObserver(observe, request = false, hooks = {}) {
  const state = { observe, request, hooks, buffer: Buffer.alloc(0), mode: 'headers', remaining: 0, status: null, disabled: false }
  return {
    data(bytes) {
      if (state.disabled || state.mode === 'eof') return
      state.buffer = Buffer.concat([state.buffer, bytes])
      while (!state.disabled && state.mode !== 'eof' && advance(state)) { /* drain framed bytes */ }
      if (state.mode === 'eof') state.buffer = Buffer.alloc(0)
    },
    end() {
      if (state.mode === 'eof') complete(state)
      else if (state.mode !== 'headers' || state.buffer.length) fail(state)
    },
    fail: () => fail(state),
  }
}

function fail(state, reason = 'HTTP framing became incomplete') {
  if (!state.disabled) {
    if (state.hooks.failure) state.hooks.failure(reason)
    else state.observe(null)
  }
  state.disabled = true
  state.buffer = Buffer.alloc(0)
}

function complete(state) {
  if (state.hooks.singleExchange && state.buffer.length) { fail(state, 'pipelined or trailing HTTP bytes are unsupported'); return }
  if (!state.request && state.status >= 300) state.observe(state.status)
  state.hooks.complete?.(state.status)
  state.mode = 'headers'
  state.status = null
}

function statusObserved(state) {
  state.hooks.status?.(state.status)
}

function headers(state) {
  const end = state.buffer.indexOf('\r\n\r\n')
  if (end < 0) {
    if (state.buffer.length > 65536) fail(state)
    return false
  }
  if (end > 65536) { fail(state); return false }
  const lines = state.buffer.subarray(0, end).toString('latin1').split('\r\n')
  state.buffer = state.buffer.subarray(end + 4)
  const first = lines.shift()
  if (lines.some((line) => !/^[!#$%&'*+.^`|~\w-]+:[\t\x20-\x7e\x80-\xff]*$/.test(line))) { fail(state); return false }
  if (state.request) return requestHeaders(state, first, lines)
  const match = /^HTTP\/1\.[01] ([1-5]\d\d)(?: |$)/.exec(first)
  if (!match) { fail(state); return false }
  state.status = Number(match[1])
  if (state.status < 200) { fail(state, 'informational response is unsupported'); return false }
  statusObserved(state)
  if (state.status < 300) state.observe(state.status)
  return bodyMode(state, lines.map((line) => line.toLowerCase()))
}

function requestHeaders(state, first, lines) {
  const match = /^(POST|GET|HEAD|PUT|DELETE|OPTIONS|PATCH) ([^ ]+) HTTP\/1\.[01]$/.exec(first)
  if (!match) { fail(state); return false }
  if (match[1] !== 'POST') { fail(state, `${match[1]} method is not a model POST`); return false }
  const pathname = match[2].split('?')[0]
  const prefix = `${state.hooks.basePath ?? '/v1'}`.replace(/\/$/, '') + '/'
  state.status = match[1] === 'POST' && pathname.startsWith(prefix) && /^(?:chat\/completions|responses|messages)$/.test(pathname.slice(prefix.length))
  if (!state.status) { fail(state, 'request is outside the configured model routes'); return false }
  state.observe(state.status)
  const fields = lines.map((line) => line.toLowerCase())
  if (!fields.some((line) => /^(content-length|transfer-encoding):/.test(line))) { complete(state); return true }
  return bodyMode(state, fields)
}

function bodyMode(state, fields) {
  const transfer = fields.filter((line) => line.startsWith('transfer-encoding:'))
  const lengths = fields.filter((line) => line.startsWith('content-length:'))
  if (transfer.length && lengths.length) { fail(state); return false }
  if (transfer.length) {
    if (transfer.length !== 1 || !/^transfer-encoding:\s*chunked\s*$/.test(transfer[0])) { fail(state); return false }
    state.mode = 'chunk'; return true
  }
  if (!lengths.length) { fail(state, 'EOF-delimited response is unsupported'); return false }
  if (lengths.length !== 1 || !/^content-length:\s*\d+\s*$/.test(lengths[0])) { fail(state); return false }
  state.remaining = Number(lengths[0].split(':')[1])
  if (!Number.isSafeInteger(state.remaining)) { fail(state); return false }
  state.mode = 'body'; return true
}

function advance(state) {
  if (state.mode === 'headers') return headers(state)
  if (state.mode === 'body' || state.mode === 'chunk-body') {
    const used = Math.min(state.remaining, state.buffer.length)
    state.buffer = state.buffer.subarray(used); state.remaining -= used
    if (state.remaining) return false
    if (state.mode === 'body') complete(state)
    else state.mode = 'chunk-end'
    return true
  }
  if (state.mode === 'chunk-end') {
    if (state.buffer.length < 2) return false
    if (state.buffer.subarray(0, 2).toString() !== '\r\n') { fail(state); return false }
    state.buffer = state.buffer.subarray(2); state.mode = 'chunk'; return true
  }
  return chunkLine(state)
}

function invalidTrailer(line) {
  return line && !/^[!#$%&'*+.^`|~\w-]+:[\t\x20-\x7e\x80-\xff]*$/.test(line)
}

function chunkLine(state) {
  const end = state.buffer.indexOf('\r\n')
  if (end < 0) {
    if (state.buffer.length > 8192) fail(state)
    return false
  }
  if (end > 8192) { fail(state); return false }
  const line = state.buffer.subarray(0, end).toString('latin1')
  state.buffer = state.buffer.subarray(end + 2)
  if (state.mode === 'trailers') {
    if (invalidTrailer(line)) { fail(state); return false }
    if (!line) complete(state)
    return true
  }
  if (!/^[\da-f]+(?:;[^\r\n]*)?$/i.test(line)) { fail(state); return false }
  state.remaining = Number.parseInt(line.split(';')[0], 16)
  if (!Number.isSafeInteger(state.remaining)) { fail(state); return false }
  state.mode = state.remaining ? 'chunk-body' : 'trailers'
  return true
}
