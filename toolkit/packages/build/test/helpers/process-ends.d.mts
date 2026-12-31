import type { EventEmitter } from 'node:events'
type Output = EventEmitter & { write(text: string, done?: () => void): boolean }
type Input = EventEmitter & { pause(): void; destroy(): void; resume(): void; setEncoding(value: string): void }
export function processEnds<T extends object>(process: T, changed?: (code: number) => void): T & {
  stdin: Input; stdout: Output; stderr: Output; exitCode: number | undefined
}
