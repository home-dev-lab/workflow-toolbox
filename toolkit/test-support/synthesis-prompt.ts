export function synthesisPrompt(parts: ReadonlyArray<string>) {
  return `synthesize: ${parts.join(', ')}`
}

export function captureSynthesisParts(captured: string[]) {
  return (parts: ReadonlyArray<string>) => {
    captured.push(...parts)
    return 'synth'
  }
}
