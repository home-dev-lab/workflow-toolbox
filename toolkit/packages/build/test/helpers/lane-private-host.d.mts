import type { HostModel } from './host-model.mjs'

export function lanePrivateHost(root: string, globals?: Record<string, unknown>, model?: HostModel): {
  process: NodeJS.Process
  output: { stdout: string, stderr: string }
  adapter: Record<string, unknown>
  cache: Map<string, unknown>
  sources: Map<string, string>
  load(name: string): LaneRuntime
}

interface LaneRuntime {
  [name: string]: unknown
  BRIEF_GATE_RUNNABLES: readonly string[]
  briefGateSectionRefusal(text: string, options?: Record<string, unknown>): string | null
  briefGateSectionScan(text: string): { runnable: boolean, commands: string[], sizeReason?: string, steps: number, lineSteps: number, structureSteps: number, joinSteps: number, fenceSteps: number }
  briefGateLineScan(text: string): { runnable: boolean, reason: string, steps: number, negationSteps: number }
  briefEvidenceLines(...args: unknown[]): string[]
  laneWorkerEnv(env: Record<string, string>, priority: string | null): Record<string, string>
  parse(argv: string[]): { error?: string, log?: string, noGateSectionReason?: string }
  main(options: Record<string, unknown>): Promise<number>
  laneHostDir(...args: unknown[]): string
  ensureLaneHostDir(...args: unknown[]): string
  laneWritablePath(...args: unknown[]): boolean
  legacyOnlyVerdict(text: string): boolean
}
