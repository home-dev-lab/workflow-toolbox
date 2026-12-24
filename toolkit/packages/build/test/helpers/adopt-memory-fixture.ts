import { createFsFromVolume, Volume } from 'memfs'
import * as fs from 'node:fs'
import { privateAdoptCli, privateAdoptEnv } from './private-adopt-cli.js'

export function adoptionMemoryFixture(root: string, pluginRoot: string) {
  const memory = createFsFromVolume(new Volume())
  memory.mkdirSync(root, { recursive: true })
  const env = privateAdoptEnv(root, { CLAUDE_PLUGIN_ROOT: pluginRoot,
    GIT_CONFIG_GLOBAL: `${root}/gitconfig` })
  const target = `${env.HOME}/.workflow-toolbox/ssh-sign-retry/wt-ssh-sign-retry.mjs`
  const readFileSync = (file: fs.PathOrFileDescriptor, ...args: unknown[]) => {
    const reader = String(file).startsWith(pluginRoot) ? fs.readFileSync : memory.readFileSync
    return Reflect.apply(reader, undefined, [file, ...args])
  }
  const run: typeof privateAdoptCli = (command, args, options) => privateAdoptCli(command, args,
    { ...options, modules: { 'node:fs': { ...memory, readFileSync,
      ...readonlySources(memory, pluginRoot) } } })
  return { root, env, target, run, exists: (file: string) => memory.existsSync(file) }
}

function readonlySources(memory: ReturnType<typeof createFsFromVolume>, pluginRoot: string) {
  const methods = ['existsSync', 'statSync', 'lstatSync', 'realpathSync', 'readdirSync'] as const
  return Object.fromEntries(methods.map(name => [name, (file: string, ...args: unknown[]) =>
    Reflect.apply(String(file).startsWith(pluginRoot) ? fs[name] : memory[name], undefined, [file, ...args])]))
}
