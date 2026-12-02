import http from 'node:http'
import { Duplex } from 'node:stream'
import { responseObserver } from './lane-http-observer.mjs'

// Node validates syntax; the bounded framing observer accounts for every supplied byte,
// including surplus that ClientRequest itself silently discards after a final response.
export function nodeResponseObserver(hooks) {
  const state = { hooks, parser: null, framed: false, disabled: false, queue: [], size: 0 }
  const fail = () => {
    if (!state.disabled) hooks.failure('model HTTP parser rejected framing')
    state.disabled = true
    state.queue = []
    state.parser?.socket.destroy()
  }
  const framing = responseObserver(() => {}, false, {
    singleExchange: true, failure: fail, status: hooks.status,
    complete() { state.framed = true },
  })
  return {
    data(bytes) {
      if (state.disabled) return
      if (state.framed) { fail(); return }
      if (!state.parser) state.parser = startParser(state, fail)
      framing.data(bytes)
      if (state.disabled) return
      if (state.parser.ready) feedParser(state, bytes, fail)
      else {
        state.size += bytes.length
        if (state.size > 65536) { fail(); return }
        state.queue.push(Buffer.from(bytes))
      }
    },
    end() { framing.end(); if (state.parser && !state.parser.response?.complete) fail() },
    fail,
  }
}

function feedParser(state, bytes, fail) {
  const { socket } = state.parser
  socket.emit('data', bytes)
  if (socket.destroyed) fail()
}

function startParser(state, fail) {
  const socket = new Duplex({ read() {}, write(_bytes, _encoding, done) { done() } })
  const parser = { socket, ready: false, response: null }
  const request = http.request({ method: 'POST', createConnection: () => socket, maxHeaderSize: 65536 }, (response) => {
    parser.response = response
    response.on('error', fail)
    response.on('end', () => {
      if (state.disabled) return
      if (!state.framed || !response.complete || socket.destroyed) { fail(); return }
      // end is deferred until the entire data callback (and both parsers) has returned.
      state.hooks.complete(response.statusCode)
      socket.destroy()
    })
    response.resume()
  })
  request.on('error', fail)
  request.on('information', fail)
  request.on('upgrade', fail)
  request.on('socket', () => {
    parser.ready = true
    for (const bytes of state.queue) {
      if (state.disabled) break
      feedParser(state, bytes, fail)
    }
    state.queue = []
  })
  request.end()
  return parser
}
