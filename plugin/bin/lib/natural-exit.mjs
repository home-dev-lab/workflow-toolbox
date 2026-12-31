// Return from the caller after this: setting exitCode does not stop control flow.
// Pass only an input owned by the finishing command, never a shared protocol stream.
export function naturalExit(code, input) {
  process.exitCode = code
  if (input) {
    input.pause()
    input.destroy()
  }
}
