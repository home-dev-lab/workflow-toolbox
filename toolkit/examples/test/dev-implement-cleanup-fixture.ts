// Shared by dev-implement-plugin-root-resolution.test.ts (the prompt emits exactly this text) and its
// .integration twin (this text resolves in a real Bash). Captured once from the emitted cleanup prompt;
// a test-owned literal, never imported from the workflow, so a drift in either direction turns a test red.
export const EMITTED_CLEANUP_EXPRESSION =
  '${CLAUDE_PLUGIN_ROOT:-${WT_PLUGIN_ROOT:-$(node -e \'const fs=require("fs");const dir=process.env.CLAUDE_CONFIG_DIR||(process.env.HOME+"/.claude");const j=JSON.parse(fs.readFileSync(dir+"/plugins/installed_plugins.json","utf8"));const p=j.plugins||j;const k=Object.keys(p).find(x=>x.startsWith("workflow-toolbox@"));console.log(p[k][0].installPath)\' 2>/dev/null)}}'

/** The resolution expression in front of the remover's script name, as the cleanup prompt emits it. */
export function extractExprFromPrompt(prompt: string): string {
  const m = /node "(\$\{CLAUDE_PLUGIN_ROOT:-[^]*?)\/bin\/wt-worktree-remove\.mjs"/.exec(prompt)
  if (!m) throw new Error('resolution expression not found in the emitted cleanup prompt')
  return m[1]!
}
