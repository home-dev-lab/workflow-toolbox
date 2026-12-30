// Reads the hook registrations of plugin.json against the word table, and builds the one command form a gated hook has.
import { ALWAYS_STARTS, GATED, type GatedHook, type UngatedHook } from './word-gate-table.js'

interface Manifest { hooks?: Record<string, { matcher?: string; hooks?: { command?: string }[] }[]> }
interface Registration { event: string; matcher: string | undefined; hook: string; command: string }

const ROOT = '${CLAUDE_PLUGIN_ROOT}'
/** Events that carry a tool call. The others never see a Bash command. */
const TOOL_EVENTS = ['PreToolUse', 'PermissionRequest', 'PermissionDenied', 'PostToolUse', 'PostToolUseFailure']

export const directCommand = (hook: string) => `node "${ROOT}/bin/${hook}"`

/** The gate is sourced, so it needs no executable bit; a missing or damaged gate falls through to the hook itself. */
export function gatedCommand({ hook, words, ignoreCase }: Pick<GatedHook, 'hook' | 'words' | 'ignoreCase'>) {
  return `set -- ${directCommand(hook)}; wt_words='${words.join('|')}'; wt_fold=${ignoreCase ? '1' : ''}; ` +
    `wt_gate="${ROOT}/bin/wt-word-gate.sh"; [ -f "$wt_gate" ] && [ -r "$wt_gate" ] && command . "$wt_gate"; exec "$@"`
}

/** The host reads a matcher as a whole-name pattern; an absent, empty or `*` matcher is every tool. */
export function reachesBash(matcher: string | undefined) {
  return !matcher || matcher === '*' || new RegExp(`^(?:${matcher})$`).test('Bash')
}

export function bashRegistrations(manifest: Manifest): Registration[] {
  return TOOL_EVENTS.flatMap((event) => (manifest.hooks?.[event] ?? [])
    .filter(({ matcher }) => reachesBash(matcher))
    .flatMap(({ matcher, hooks = [] }) => hooks.map(({ command = '' }) =>
      ({ event, matcher, hook: /\/bin\/(wt-[\w-]+-hook\.mjs)"/.exec(command)?.[1] ?? command, command }))))
}

const label = ({ event, matcher, hook }: Pick<Registration, 'event' | 'matcher' | 'hook'>) => `${event} ${matcher ?? '(every tool)'} ${hook}`

function problemOf(entry: Registration, gated: Map<string, GatedHook>, always: Map<string, UngatedHook>) {
  const name = label(entry)
  const words = gated.get(name)
  if (words) return entry.command === gatedCommand(words) ? [] : [`${name}: the command is not the gated form with the words of the table`]
  if (!always.has(name)) return [`${name}: neither gated on words nor listed as always starting, with a reason (helpers/word-gate-table.ts)`]
  return entry.command === directCommand(entry.hook) ? [] : [`${name}: listed as always starting, but its command is not the plain one`]
}

export function registrationProblems(manifest: Manifest, gated = GATED, always = ALWAYS_STARTS) {
  const gatedByName = new Map(gated.map((entry) => [label(entry), entry]))
  const alwaysByName = new Map(always.map((entry) => [label(entry), entry]))
  const registered = bashRegistrations(manifest)
  const names = registered.map(label)
  const declared = [...gated, ...always].map(label)
  return [
    ...registered.flatMap((entry) => problemOf(entry, gatedByName, alwaysByName)),
    ...declared.filter((name) => !names.includes(name)).map((name) => `${name}: in the table but not registered`),
    ...[names, declared].flatMap((list) => list.filter((name, index) => list.indexOf(name) !== index)).map((name) => `${name}: named twice`),
  ]
}
