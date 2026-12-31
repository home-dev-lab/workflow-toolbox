export function codexAnswer() {
  return { status: 0, stdout: 'astra answer\n', stderr: '' }
}

export async function acceptRow({ row }: { row: { decision: string } }) {
  row.decision = 'accepted'
}

export function empty(): never[] {
  return []
}

export function fixtureUuid(next: () => number) {
  return () => `fixture-uuid-${next()}`
}

export function advanceTimer(advance: (ms: number) => void) {
  return (done: () => void, ms: number) => { advance(ms); done() }
}
