export function appendTo(values) {
  return value => values.push(value)
}

export function writeTo(chunks) {
  return chunk => { chunks.push(String(chunk)); return true }
}
