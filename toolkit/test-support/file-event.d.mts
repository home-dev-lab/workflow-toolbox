import type { EventEmitter } from 'node:events'

export const FILE_EVENT_POLL_MS: number
export interface FileEventOptions {
  child?: Pick<EventEmitter, 'once' | 'off'> & { exitCode: number | null, signalCode: string | null }
  description?: string
  pollMs?: number
  timeoutMs?: number
  signal?: AbortSignal
  recursive?: boolean
}
export function fileEvent(directory: string, complete: () => boolean, options?: FileEventOptions): {
  promise: Promise<void>
  close: () => void
}
