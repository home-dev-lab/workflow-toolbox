import { createFsFromVolume, Volume } from 'memfs'
import * as nativeFs from 'node:fs'
import * as nativePromises from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { moduleSandbox } from './module-sandbox.js'
import { isolatedModule } from './isolated-module.js'
import type * as Program from './arc-watch-program.js'
import { vi } from 'vitest'
import { hostDirectory, onHostVolume } from '../../../../test-support/host-volume.mjs'

const volume = new Volume()
export const fs = onHostVolume(createFsFromVolume(volume))
export const fsp = fs.promises as unknown as typeof nativePromises
const modules = {
  'node:fs': fs as unknown as typeof nativeFs,
  'node:fs/promises': fsp,
  'node:os': { tmpdir: () => hostDirectory('/watch-fixtures') },
  './isolated-module.js': { isolatedModule },
  './module-sandbox.js': { moduleSandbox },
}
fs.mkdirSync('/watch-fixtures', { recursive: true })
// Source compilation is the only checkout read; every program data operation uses this volume.
const program = moduleSandbox(modules, { setImmediate, Date, console, performance })
  .load(fileURLToPath(new URL('./arc-watch-program.ts', import.meta.url))) as typeof Program

export const { about, agent, agentFile, at, calls, CHILD, childOf, childStuck, declare, ended,
  endTurn, inFolder, launch, message, MIN, PILOT, pilotAsleep, SESSION, sleepingPair, told,
  wakePilotAt, watch, write } = program
export type Rec = Program.Rec

export function useWatchFolder(beforeEach: (hook: () => void) => void, afterEach: (hook: () => void) => void) {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'performance'] })
    vi.setSystemTime(at(0))
  })
  program.useWatchFolder(beforeEach, afterEach)
  afterEach(() => { vi.useRealTimers() })
}
