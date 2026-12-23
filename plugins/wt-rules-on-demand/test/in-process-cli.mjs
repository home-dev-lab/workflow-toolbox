// Isolated script globals and explicit environment, without starting another process.
import { Worker } from 'node:worker_threads';
import { pathToFileURL } from 'node:url';

const collect = (stream) => new Promise((resolve) => {
  let text = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => { text += chunk; });
  stream.on('end', () => resolve(text));
});

export function inheritedPreloads(execArgv = process.execArgv) {
  const kept = [];
  for (let index = 0; index < execArgv.length; index++) {
    if (/^--(?:import|require)=/.test(execArgv[index])) kept.push(execArgv[index]);
    else if (/^--(?:import|require)$/.test(execArgv[index]) && index + 1 < execArgv.length) {
      kept.push(`${execArgv[index]}=${execArgv[++index]}`);
    }
  }
  return kept;
}

const FAKE_DATE = new URL('./fixtures/worker-fake-date.mjs', import.meta.url).href;

export async function runScript(script, args, { env, preload, clockMs = 1790848800000 } = {}) {
  if (!env || typeof env !== 'object') throw new TypeError('runScript needs an explicit env object');
  const imports = [...(preload ? [pathToFileURL(preload).href] : []), FAKE_DATE];
  const worker = new Worker(script, { argv: args, env,
    execArgv: [...inheritedPreloads(), ...imports.map((href) => `--import=${href}`)],
    workerData: { fakeDateMs: clockMs }, stdout: true, stderr: true });
  const output = Promise.all([collect(worker.stdout), collect(worker.stderr)]);
  let failure = '';
  worker.on('error', (error) => { failure = `${error?.stack ?? error}\n`; });
  const status = await new Promise((resolve) => worker.on('exit', resolve));
  const [stdout, stderr] = await output;
  return { status, stdout, stderr: stderr + failure };
}
