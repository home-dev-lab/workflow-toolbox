import type { Justifications, ScanResult } from './hook-output-scan.js'

interface HookManifest { hooks?: Record<string, Array<{ hooks?: Array<{ command?: string }> }>> }

// The one shell form a registration may take: `set -- <direct command>; <word gate>; exec "$@"`. It runs the direct
// command or nothing, so what is judged is that command.
const WORD_GATED = /^set -- (node "[^"]+"); wt_words='[^']*'; wt_fold=1?; wt_gate="\$\{CLAUDE_PLUGIN_ROOT\}\/bin\/wt-word-gate\.sh"; \[ -f "\$wt_gate" \] && \[ -r "\$wt_gate" \] && command \. "\$wt_gate"; exec "\$@"$/

/** The plugin file a registration runs. Only a direct plugin-root executable is statically covered. */
function executable(command: string) {
  const direct = WORD_GATED.exec(command)?.[1] ?? command
  return /^(?:[\w./-]+\s+)?(["']?)\$\{CLAUDE_PLUGIN_ROOT\}\/([^"'\s]+)\1\s*$/.exec(direct)?.[2]
}

function registerCommand(command: string, event: string, files: Set<string>, exceptions: Justifications, result: ScanResult) {
  // Shell and inline forms need a proof.
  const file = executable(command)
  const supported = file && /\.(?:mjs|js|cjs)$/.test(file)
  if (supported && files.has(file)) return file
  const key = `.claude-plugin/plugin.json:${event}:${command}`
  const entry = exceptions.get(key)
  if (entry?.reason.trim() && typeof entry.prove === 'function') result.justified.add(key)
  else if (file && !supported) result.problems.push(`${file}: registered hook executable type is unsupported`)
  else result.problems.push(`${key}: registered hook command cannot resolve to a scanned source file; requires a reason and serialized-output contract proof`)
  return undefined
}

export function scanManifest(manifest: HookManifest, files: Set<string>, exceptions: Justifications = new Map()) {
  const registrations = new Map<string, Set<string>>()
  const result: ScanResult = { emissions: 0, problems: [], justified: new Set() }
  for (const [event, groups] of Object.entries(manifest.hooks ?? {})) {
    for (const group of groups) {
      for (const hook of group.hooks ?? []) {
        const file = registerCommand(hook.command ?? '', event, files, exceptions, result)
        if (!file) continue
        const events = registrations.get(file) ?? new Set<string>()
        events.add(event)
        registrations.set(file, events)
      }
    }
  }
  return { registrations, result }
}
