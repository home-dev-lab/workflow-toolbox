// The SubagentStart command's work. Its process surfaces come in as arguments (input reader, environment, working
// directory, stdout and stderr writers); the entry, subagent-start.mjs, hands in the real ones.
import { resolve } from 'node:path';
import { configDirectory } from '../paths.js';
import { parsePreserveRules } from '../scripts/preserve-list.mjs';

const enabled = (env) => ['true', '1'].includes(env.CLAUDE_PLUGIN_OPTION_ENABLED);

// The rule names to serve, or null when this spawn gets nothing at all.
function listedRules(event, env) {
  if (!enabled(env)) return null;
  const type = event?.agent_type;
  if (typeof type !== 'string' || !type) return null;
  return parsePreserveRules(env.WT_ROD_PRESERVE_RULES).get(type) ?? null;
}

async function contextFor(event, env, cwd) {
  const names = listedRules(event, env);
  const configDir = names && configDirectory(env);
  if (!configDir) return '';
  // The engine resolves from the session root, or from the call's cwd without one: a cwd that differs is a second root.
  const agentDir = typeof event.cwd === 'string' && event.cwd ? resolve(event.cwd) : null;
  const root = resolve(env.CLAUDE_PROJECT_DIR || agentDir || cwd());
  const { preserveContext } = await import('../scripts/preserve-rules.mjs');
  return preserveContext({ names, root, agentDir, configDir });
}

// io = { readInput(), env, cwd(), stdout(text), stderr(text) }. Never throws: any error is one stderr line.
export async function subagentStart({ readInput, env, cwd, stdout, stderr }) {
  try {
    const context = await contextFor(await readInput(), env, cwd);
    if (context) {
      const output = JSON.stringify({ hookSpecificOutput: { hookEventName: 'SubagentStart', additionalContext: context } });
      stdout(output);
    }
  } catch (error) {
    const reason = String(error?.message ?? error).replace(/[\r\n]+/g, ' ');
    stderr(`wt-rules-on-demand: sub-agent pre-serve failed: ${reason}\n`);
  }
}
