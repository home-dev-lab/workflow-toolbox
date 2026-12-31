// Hooks own one JSON input. Release the pipe once that document has arrived.
export function readHookPayload(input, callback = () => {}) {
  return new Promise((resolve) => {
    let raw = ''
    const finish = (value) => {
      input.removeListener('data', onData)
      input.removeListener('end', onEnd)
      input.removeListener('error', onError)
      input.pause()
      input.destroy()
      callback(value)
      resolve(value)
    }
    const onError = () => finish(null)
    const onEnd = () => {
      let value = null
      try { value = JSON.parse(raw) } catch {}
      finish(value)
    }
    const onData = (chunk) => {
      raw += chunk
      let value
      try { value = JSON.parse(raw) } catch {
        if (raw.endsWith('\n') && !/^\s*[\[{]/.test(raw)) finish(null)
        return
      }
      finish(value)
    }
    input.setEncoding('utf8')
    input.on('data', onData)
    input.once('end', onEnd)
    input.once('error', onError)
  })
}
