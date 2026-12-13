export interface UnitHost {
  load(file: string): Record<string, (...args: unknown[]) => unknown>
}
export function unitHost(options?: { fs?: unknown }): UnitHost
