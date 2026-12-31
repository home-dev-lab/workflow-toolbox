export function captureSynthesisParts(captured: string[]) {
  return (parts: ReadonlyArray<string>) => {
    captured.push(...parts)
    return 'synth'
  }
}
