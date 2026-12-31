import { createReadStream } from 'node:fs'

export const ARTIFACT_MEDIA_TYPES = new Map([
  ['.mp3', 'audio/mpeg'], ['.wav', 'audio/wav'], ['.mp4', 'video/mp4'], ['.webm', 'video/webm'],
])

function mediaRange(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header ?? '')
  if (!match || (!match[1] && !match[2])) return null
  const total = BigInt(size)
  const first = match[1] ? BigInt(match[1]) : null
  const last = match[2] ? BigInt(match[2]) : null
  return resolveMediaRange(first, last, total, size)
}

function resolveMediaRange(first, last, total, size) {
  if (first !== null && last !== null && first > last) return null
  if (total === 0n) return false
  if (first === null) return suffixMediaRange(last, total, size)
  if (first >= total) return false
  return { start: Number(first), end: last === null || last >= total ? size - 1 : Number(last) }
}

function suffixMediaRange(last, total, size) {
  if (last === 0n) return false
  return { start: Number(last >= total ? 0n : total - last), end: size - 1 }
}

export async function sendArtifactMedia({ target, size, contentType, range, response, method, csp }) {
  const selected = mediaRange(range, size)
  const headers = {
    'Content-Type': contentType, 'Accept-Ranges': 'bytes', 'Content-Length': size,
    'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': csp,
  }
  if (selected === false) {
    response.writeHead(416, { ...headers, 'Content-Length': 0, 'Content-Range': `bytes */${size}` })
    response.end(); return
  }
  if (selected) {
    headers['Content-Length'] = selected.end - selected.start + 1
    headers['Content-Range'] = `bytes ${selected.start}-${selected.end}/${size}`
  }
  response.writeHead(selected ? 206 : 200, headers)
  if (method === 'HEAD' || size === 0) { response.end(); return }
  const source = createReadStream(target, selected ?? {})
  await pipeMedia(source, response)
}

function pipeMedia(source, response) {
  return new Promise((resolve) => {
    const close = () => source.destroy()
    response.once('close', close)
    source.once('error', (error) => response.destroy(error))
    source.once('close', () => { response.removeListener('close', close); resolve() })
    if (response.destroyed) source.destroy()
    else source.pipe(response)
  })
}
