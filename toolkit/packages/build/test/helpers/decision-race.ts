// Race helpers shared by the decision-store unit tests (which drive them with doubles) and the
// integration race file (which drives them with real child processes).
import { EventEmitter } from 'node:events'

export type RaceResult = { source: string, winner?: string, loser?: boolean }
export type JsonChild = EventEmitter & { stdout: EventEmitter | null }

// Settle on 'close', not 'exit': Node may emit 'exit' while the child's stdout still holds data.
// A parse failure rejects, so a torn read fails the test at once instead of hanging Promise.all.
export function childJson(child: JsonChild, label: string): Promise<RaceResult> {
  return new Promise((resolve, reject) => {
    let output = ''
    child.stdout?.on('data', (chunk) => { output += chunk })
    child.on('error', reject)
    child.on('close', (code) => {
      if (code !== 0) return reject(new Error(`child ${label} exited ${code}: ${output}`))
      try { resolve(JSON.parse(output)) } catch (error) { reject(new Error(`child ${label} wrote unparseable output ${JSON.stringify(output)}`, { cause: error })) }
    })
  })
}

// Children block on the start gate until every ready marker exists, so a child that settles first
// died or gave up; stop polling at once and name it instead of waiting out the test timeout.
export async function awaitMarkers(markersReady: () => boolean, children: Promise<unknown>[], pause: () => Promise<unknown>): Promise<void> {
  let early: Error | undefined
  children.forEach((child, index) => child.then(
    () => { early ??= new Error(`child ${index} settled before every ready marker existed`) },
    (error: unknown) => {
      const reason = error instanceof Error ? error.message : String(error)
      early ??= new Error(`child ${index} failed before every ready marker existed: ${reason}`, { cause: error })
    },
  ))
  while (!markersReady()) {
    await pause()
    if (early) throw early
  }
}

// Open the start gate once the markers exist. On a failed wait, open it too and let every surviving
// child finish before failing, so none of them is still writing after the test has ended.
export async function startWhenReady(markersReady: () => boolean, children: Promise<unknown>[], pause: () => Promise<unknown>, openGate: () => void): Promise<void> {
  try {
    await awaitMarkers(markersReady, children, pause)
  } catch (error) {
    openGate()
    await Promise.allSettled(children)
    throw error
  }
  openGate()
}
