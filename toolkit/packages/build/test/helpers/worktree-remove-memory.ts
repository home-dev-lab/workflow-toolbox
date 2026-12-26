import * as files from 'node:fs'
import { tmpdir } from 'node:os'
import path, { join, posix, resolve } from 'node:path'
import { runInNewContext } from 'node:vm'
import { expect } from 'vitest'
import { fixtureKey } from './fixture-path.js'
// @ts-expect-error runtime test-support module
import { sourceFunctions } from '../../../../test-support/source-functions.mjs'
// @ts-expect-error runtime module
import { createBoardClient } from '../../../../../plugin/bin/lib/board-http-client.mjs'

const plugin = new URL('../../../../../plugin/bin/', import.meta.url)
const readSource = files.readFileSync
const commandSource = readSource(new URL('wt-worktree-remove.mjs', plugin), 'utf8')
const reportSource = new URL('lib/lifecycle-report-edge.mjs', plugin)
const pointerSource = new URL('lib/host/board-pointer.mjs', plugin)
const usage = 'Usage: node wt-worktree-remove.mjs --dir <absolute-worktree-path> [--board-id <id>] [--force]'
const names = ['readWorktreeRetentionMarker', 'sameWorktree', 'assertMarkerTargetsWorktree',
  'assertMarkerUnchanged', 'assertCardOnBoard', 'removeLifecycleWorktree']
const report = sourceFunctions(reportSource, names, {
  fs: files, path, Error,
  hostPlatform: 'linux', WORKTREE_RETENTION_FILE: '.lane/worktree-retention.json',
  BOARD_REMEDY: 'restore access to the board (the planka_mcp_url plugin option) and rerun',
})
let fixtureRoot: string | undefined
const denied = new Set<string>()
const pointers = sourceFunctions(pointerSource, ['resolveBoardPointer', 'canonicalPath'], {
  ...files, join, dirname: (dir: string) => dir === fixtureRoot ? dir : path.dirname(dir), statSync: pointerStat,
})

function pointerStat(file: string) {
  if (denied.has(path.dirname(file))) throw Object.assign(new Error('permission denied'), { code: 'EACCES' })
  return files.statSync(file)
}

export const removeLifecycleWorktree = report.removeLifecycleWorktree
export const resolveBoardPointer = pointers.resolveBoardPointer
export { tmpdir }
export const { existsSync, mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } = files
export function mkdtempSync(prefix: string) {
  // Production canonicalises the tree; macOS spells its temp directory through a link (/var -> /private/var).
  fixtureRoot = files.realpathSync.native(files.mkdtempSync(prefix))
  return fixtureRoot
}
export function chmodSync(file: string, mode: number) {
  files.chmodSync(file, mode)
  if (mode === 0) denied.add(file)
  else denied.delete(file)
}
export function symlinkSync(target: string, file: string, type: string) {
  expect(type).toBe('junction'); files.symlinkSync(target, file, 'junction')
}
export function resetFixture() {
  if (fixtureRoot) files.rmSync(fixtureRoot, { recursive: true, force: true })
  fixtureRoot = undefined
  denied.clear()
}
export const isOrchestratorSource = (file: string) => /[\\/]wt-run-orchestrator\.mjs$/.test(file)
export function readFileSync(file: string, encoding: BufferEncoding) {
  return isOrchestratorSource(file) ? readSource(file, 'utf8') : files.readFileSync(file, encoding)
}

type Card = { id: string; listId: string; boardId?: string } | null
type BoardState = { card: Card; calls: string[]; cardCalls: string[] }

function response(value: unknown, id: unknown) {
  return { ok: true, status: 200, headers: new Headers(), text: async () => JSON.stringify({ jsonrpc: '2.0', id: id ?? null, result: value }) }
}

function boardRequest(state: BoardState) {
  return async (url: string, options: { method: string; body: string; headers: Record<string, string> }) => {
    expect(url).toBe('http://board.invalid/mcp')
    expect(options.method).toBe('POST')
    expect(options.headers).toEqual({ 'content-type': 'application/json', accept: 'application/json, text/event-stream' })
    const rpc = JSON.parse(options.body)
    let value: unknown = {}
    if (rpc.method === 'tools/call') {
      const { name, arguments: args } = rpc.params
      if (name === 'get_card') {
        expect(args).toEqual({ cardId: 'card' }); state.cardCalls.push('card'); value = state.card
      } else {
        expect(name).toBe('get_board')
        expect(args).toEqual({ boardId: expect.any(String), cardsSummary: true })
        state.calls.push(args.boardId)
        value = { lists: args.boardId === 'B1' ? [{ id: 'done', name: 'Done' }, { id: 'open', name: 'In Progress' }] : [] }
      }
      value = { content: [{ type: 'text', text: JSON.stringify(value) }] }
    } else if (rpc.method === 'initialize') expect(rpc.params).toEqual({ protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'wt-orchestrator', version: '1.0.0' } })
    else expect(rpc.method).toBe('notifications/initialized')
    return response(value, rpc.id)
  }
}

const sameFixturePath = (actual: unknown, expected: string) => expect(fixtureKey(String(actual))).toBe(fixtureKey(expected))

export function removalGit(project: string) {
  return (program: string, args: string[], options: Record<string, unknown>) => {
    expect(program).toBe('git')
    const root = args.at(-1)!
    if (args[2] === 'rev-parse') {
      expect([args[0], ...args.slice(2)]).toEqual(['-C', 'rev-parse', '--git-common-dir'])
      sameFixturePath(options.cwd, posix.dirname(fixtureKey(args[1]!)))
      expect(options.encoding).toBe('utf8')
      return join(project, '.git')
    }
    expect([args[0], ...args.slice(2, 5)]).toEqual(['-C', 'worktree', 'remove', '--force'])
    sameFixturePath(args[1], project)
    expect(args).toHaveLength(6)
    sameFixturePath(options.cwd, project)
    expect(options.stdio).toBe('inherit')
    // A host spelling keeps its drive; only a foreign spelling needs the one-volume key.
    files.rmSync(path.isAbsolute(root) ? root : fixtureKey(root), { recursive: true, force: true })
    return ''
  }
}

export async function runRemoval(target: string, args: string[], cwd: string, project: string, state: BoardState, source = commandSource) {
  let stderr = ''
  const process = { argv: ['node', 'wt-worktree-remove.mjs', '--dir', target, '--force', ...args], cwd: () => cwd,
    stdout: { write: (text: string) => { void text } }, stderr: { write: (text: string) => { stderr += text } }, exitCode: 0 }
  const context = { join, resolve, process, Error, ...pointers, ...report, USAGE: usage,
    resolveWorkflowToolboxOption: (name: string) => { expect(name).toBe('planka_mcp_url'); return { value: 'http://board.invalid/mcp' } },
    createBoardClient: (options: Record<string, unknown>) => createBoardClient({ ...options, fetch: boardRequest(state) }),
    removeLifecycleWorktree: (options: Record<string, unknown>) => report.removeLifecycleWorktree({ ...options, git: removalGit(project) }) }
  await runInNewContext(`(async () => {\n${source.replace(/^#!.*\n/, '').replace(/^import .*\n/gm, '')}\n})()`, context)
  return { code: process.exitCode, stderr }
}
