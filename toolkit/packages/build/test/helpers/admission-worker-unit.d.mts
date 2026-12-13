export function admissionWorkerUnit(options: { verdict?: unknown, timeout?: boolean, error?: string, code?: number }, source?: string): Promise<{
  value: string | null, calls: unknown[][],
}>
