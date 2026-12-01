/**
 * Pins the hook's clock and lets every installer child run to completion, so host scheduling
 * latency cannot spend the hook's elapsed budget inside a functional test. Budget tests that
 * need a moving clock override Date.now after this prelude. Only the outer bounded spawn keeps
 * a wall-clock safety net.
 */
export function adoptHookClock(): string {
  return `
    import cp from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    const nativeSpawn = cp.spawnSync;
    Date.now = () => 0;
    cp.spawnSync = function(command, args, options) {
      // The hook has already computed and passed its timeout; drop it so the real installer finishes.
      return nativeSpawn.call(this, command, args, { ...options, timeout: undefined });
    };
    syncBuiltinESMExports();
  `
}
