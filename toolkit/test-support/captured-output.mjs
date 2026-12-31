export function appendTo(values) {
  return value => values.push(value)
}

export function writeTo(chunks) {
  return chunk => { chunks.push(String(chunk)); return true }
}

export function recordTo(values) {
  return value => { values.push(value) }
}

export function appendFileTo(values) {
  return (_path, value) => values.push(value)
}

export function logLine(write) {
  return text => { write(`${text}\n`) }
}

export function acceptingWrite(write) {
  return chunk => { write(String(chunk)); return true }
}
