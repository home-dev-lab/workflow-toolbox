import { unloadWatchMain } from '../scripts/unload-watch-hook.mjs';

// This command hook survives a Function Hooks worker crash and never blocks a session on errors.
try { unloadWatchMain(); } catch { /* Detection is best effort; stdout is reserved for complete announcements. */ }
process.exitCode = 0;
