export function appendTo<T>(values: T[]): (value: T) => number
export function writeTo(chunks: string[]): (chunk: unknown) => true
export function recordTo<T>(values: T[]): (value: T) => void
export function appendFileTo<T>(values: T[]): (path: string, value: T) => number
export function logLine(write: (text: string) => void): (text: string) => void
export function acceptingWrite(write: (text: string) => void): (chunk: unknown) => true
