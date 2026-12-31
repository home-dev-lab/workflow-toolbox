import type { Readable } from 'node:stream'

export function readHookPayload(input: Readable, callback?: (value: unknown) => void): Promise<unknown>
