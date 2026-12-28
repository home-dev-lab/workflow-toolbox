// integration: cached installations and private broker sockets exercise executable currency across processes.
import assert from 'node:assert/strict'
import { spawnSync } from '../../../../test-support/bounded-hook-spawn.mjs'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export function assertAcquisitionProjectCurrency(plugin, scenario = 'library') {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'wt-currency-project-')))
  try { proveAcquisitionProject(root, plugin, scenario) } finally { rmSync(root, { recursive: true, force: true }) }
}

function proveAcquisitionProject(root, plugin, scenario) {
  const own = path.join(root, 'plugins/cache/workflow-toolbox/workflow-toolbox/old')
  const target = path.join(root, 'plugins/cache/workflow-toolbox/workflow-toolbox/new')
  const project = path.join(root, 'project'), service = path.join(root, 'service')
  mkdirSync(project); mkdirSync(service)
  for (const [install, version] of [[own, 'old'], [target, 'new']]) {
    cpSync(path.join(plugin, 'bin'), path.join(install, 'bin'), { recursive: true })
    mkdirSync(path.join(install, '.claude-plugin'))
    writeFileSync(path.join(install, '.claude-plugin/plugin.json'), JSON.stringify({ name: 'workflow-toolbox', version }))
  }
  const order = path.join(own, 'bin/lib/suite-lock-order.mjs')
  writeFileSync(order, readFileSync(order, 'utf8').replace('SUITE_LOCK_ORDER_VERSION = 4', 'SUITE_LOCK_ORDER_VERSION = 3'))
  writeFileSync(path.join(root, 'plugins/installed_plugins.json'), JSON.stringify({ plugins: {
    'workflow-toolbox@workflow-toolbox': [{ scope: 'user', installPath: target, version: 'new' },
      ...((scenario === 'memo' || scenario.startsWith('mutation-')) ? [] : [{ scope: 'project', projectPath: project, installPath: own, version: 'old' }])],
  } }))
  if (scenario === 'broker-null') writeFileSync(path.join(root, 'plugins/installed_plugins.json'), JSON.stringify({ plugins: {
    'workflow-toolbox@workflow-toolbox': [{ scope: 'user', installPath: own, version: 'old' },
      { scope: 'project', projectPath: project, installPath: target, version: 'new' }],
  } }))
  const script = acquisitionScript({ root, own, project }, scenario)
  const env = { ...process.env, HOME: root, USERPROFILE: root, CLAUDE_CONFIG_DIR: root, CLAUDE_PROJECT_DIR: ['broker-env', 'broker-null'].includes(scenario) ? project : service,
    WT_SUITE_LOCK_DIR: path.join(root, 'locks'), WT_SUITE_LOCK_BROKER: '', WT_SUITE_LEASE: '', WT_SUITE_LOCK: '', NODE_OPTIONS: '' }
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { env, cwd: service, encoding: 'utf8', timeout: 20_000 })
  assert.equal(result.status, 0, `explicit acquisition cwd must outrank environment and service cwd: ${result.stderr}`)
}

function acquisitionScript({ root, own, project }, scenario) {
  const url = JSON.stringify(pathToFileURL(path.join(own, 'bin/lib/suite-lock.mjs')).href)
  const options = JSON.stringify({ root: path.join(root, 'locks'), cwd: project, light: true })
  if (scenario.startsWith('mutation-')) return mutationScript(root, own, scenario)
  if (scenario === 'memo') return `
    import assert from 'node:assert/strict'; import fs from 'node:fs';
    import childProcess from 'node:child_process'; import { syncBuiltinESMExports } from 'node:module';
    let probes = 0; childProcess.spawnSync = () => { probes++; return { status: 0, stdout: '3' } }; syncBuiltinESMExports();
    const { acquireSuiteLock, releaseSuiteLock } = await import(${url});
    for (let i = 0; i < 2; i++) releaseSuiteLock(await acquireSuiteLock(${options}));
    assert.equal(probes, 1, 'two consecutive enqueues must share one equal-order probe');
    fs.appendFileSync(${JSON.stringify(path.join(root, 'plugins/installed_plugins.json'))}, ' ');
    releaseSuiteLock(await acquireSuiteLock(${options}));
    assert.equal(probes, 2, 'registry identity change must re-probe the next enqueue');`
  if (scenario.startsWith('broker')) return `
    import assert from 'node:assert/strict';
    const { acquireSuiteLock, releaseSuiteLock, readSuiteLock } = await import(${url});
    const { createSuiteLockBroker } = await import(${JSON.stringify(pathToFileURL(path.join(own, 'bin/lib/host/lane-suite-lock-broker.mjs')).href)});
    const socket = ${JSON.stringify(path.join(root, 'broker.sock'))};
    const broker = createSuiteLockBroker(${JSON.stringify(scenario === 'broker-null' ? { root: null } : scenario === 'broker-env' ? {} : { root: project })});
    await new Promise(resolve => broker.listen(socket, resolve));
    const acquire = () => acquireSuiteLock({ light: true, env: { ...process.env, WT_SUITE_LOCK_BROKER: socket } });
    try {
      if (${JSON.stringify(scenario)} === 'broker-null') await assert.rejects(async () => { releaseSuiteLock(await acquire()); }, { code: 'WT_SUITE_LOCK_STALE_CLIENT' }, 'null broker root must select the newer project install and refuse');
      else {
        const lease = await acquire();
        try {
          if (${JSON.stringify(scenario)} === 'broker-ticket') assert.equal(readSuiteLock().holder.cwd, process.cwd(), 'broker ticket cwd must remain the service cwd while root selects the install');
        } finally { releaseSuiteLock(lease); }
      }
    }
    finally { broker.releaseAll(); await new Promise(resolve => broker.close(resolve)); }`
  return `const { acquireSuiteLock, releaseSuiteLock } = await import(${url}); releaseSuiteLock(await acquireSuiteLock(${options}));`
}

function mutationScript(root, own, scenario) {
  const target = path.join(root, 'plugins/cache/workflow-toolbox/workflow-toolbox/new')
  return `
    import assert from 'node:assert/strict'; import fs from 'node:fs';
    const { staleSuiteLockClient } = await import(${JSON.stringify(pathToFileURL(path.join(own, 'bin/lib/host/suite-lock-client-currency.mjs')).href)});
    const order = ${JSON.stringify(path.join(target, 'bin/lib/suite-lock-order.mjs'))};
    const source = fs.readFileSync(order, 'utf8');
    const check = () => staleSuiteLockClient({ moduleUrl: ${JSON.stringify(pathToFileURL(path.join(own, 'bin/lib/suite-lock.mjs')).href)}, ownOrderVersion: 3 });
    if (${JSON.stringify(scenario)} === 'mutation-admission') fs.writeFileSync(order, source.replace('SUITE_LOCK_ORDER_VERSION = 4', 'SUITE_LOCK_ORDER_VERSION = 3'));
    assert.equal(check()?.orderVersion ?? null, ${scenario === 'mutation-admission' ? 'null' : '4'});
    if (${JSON.stringify(scenario)} === 'mutation-cli') fs.rmSync(${JSON.stringify(path.join(target, 'bin/wt-suite-lock.mjs'))});
    else fs.writeFileSync(order, ${scenario === 'mutation-admission' ? 'source' : "source.replace('SUITE_LOCK_ORDER_VERSION = 4', 'SUITE_LOCK_ORDER_VERSION = 3')"});
    assert.equal(check()?.orderVersion ?? null, ${scenario === 'mutation-admission' ? '4' : 'null'}, 'executable mutation must refresh the next real-filesystem currency verdict');`
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const plugin = process.env.WT_CURRENCY_TEST_PLUGIN_ROOT ?? fileURLToPath(new URL('../../../../../plugin', import.meta.url))
  let failures = 0
  const acquisitions = ['library', 'memo', 'mutation-cli', 'mutation-order', 'mutation-admission',
    ...(process.platform === 'win32' ? [] : ['broker', 'broker-env', 'broker-null', 'broker-ticket'])]
    .map((scenario) => ({ name: `cached acquisition: ${scenario}`, run: () => assertAcquisitionProjectCurrency(plugin, scenario) }))
  for (const { name, run } of acquisitions) {
    try { run(); console.log(`PASS ${name}`) }
    catch (error) { failures++; console.error(`FAIL ${name}\n${error.stack}`) }
  }
  console.log(`${acquisitions.length} cases; ${failures} failed`)
  process.exitCode = failures ? 1 : 0
}
