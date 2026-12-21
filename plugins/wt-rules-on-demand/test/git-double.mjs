// A recording stand-in for the promise form of execFile that judge-extract runs as `git` (extractCases option `git`).
// It never starts a process: each call is recorded as one argv array, and the answer comes from the case.

// What the real git answers in a directory that is not a repository: execFile rejects, exit status 128.
export function notARepository() {
  throw Object.assign(new Error('fatal: not a git repository (or any of the parent directories): .git'), { code: 128 });
}

export function gitDouble(answer = notARepository) {
  const calls = [];
  const run = async (file, args) => {
    calls.push([file, ...args]);
    return answer(args);
  };
  return { calls, run };
}

// One committed version of a rule: `log` names the commit, `rev-parse` the prefix, `show` the committed source.
export function committedRule({ commit, prefix = '', source }) {
  const answers = { log: `${commit}\n`, 'rev-parse': `${prefix}\n`, show: source };
  return (args) => {
    const stdout = answers[args[2]];
    if (stdout === undefined) throw Object.assign(new Error(`unexpected git ${args[2]}`), { code: 'ERR_UNMODELLED_GIT' });
    return { stdout, stderr: '' };
  };
}
