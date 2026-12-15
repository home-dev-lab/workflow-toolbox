import type * as fs from 'node:fs'

export interface HostModel {
  platform: NodeJS.Platform
  fs: typeof fs
  getuid: (() => number) | undefined
}

export function runnerHost(): HostModel
export function windowsHost(base?: typeof fs): HostModel
export function hostProcessFields(host: HostModel, uid?: () => number): { platform: NodeJS.Platform, getuid?: () => number }
