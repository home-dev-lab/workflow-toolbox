// Execute injected currency policy cases; real installation acquisitions live in the integration twin.
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import path from 'node:path'
import { staleSuiteLockClient, suiteLockReplacementCommand } from '../../../../../plugin/bin/lib/host/suite-lock-client-currency.mjs'
export { assertAcquisitionProjectCurrency } from './suite-lock-currency-fixes.integration.test.mjs'

function fixture() {
  const own = 'C:\\Config\\plugins\\cache\\workflow-toolbox\\workflow-toolbox\\old'
  const target = 'C:\\Config\\plugins\\cache\\workflow-toolbox\\workflow-toolbox\\new'
  const registry = { mtimeMs: 1, size: 100 }, manifest = { mtimeMs: 1, size: 50 }
  const files = new Map()
  const state = { order: '4', status: 0, target, registry, manifest, files, now: 0 }
  const probes = [], reads = [], warnings = []
  const io = {
    realpathSync: (file) => file,
    statSync: (file) => {
      const stat = file.endsWith('installed_plugins.json') ? registry : file.endsWith('plugin.json') ? manifest : files.get(file)
      if (stat === null) throw new Error('missing executable')
      return { isFile: () => true, mtimeMs: 1, size: 10, ino: 1, ...stat }
    },
    readFileSync: (file) => {
      reads.push(file)
      if (file.endsWith('installed_plugins.json')) return JSON.stringify({ plugins: {
        'workflow-toolbox@workflow-toolbox': [{ scope: 'user', installPath: state.target, version: 'new' }],
      } })
      return file.endsWith('plugin.json') ? JSON.stringify({ name: 'workflow-toolbox', version: 'new' }) : ''
    },
    spawnSync: (command, args) => { probes.push({ command, args }); return { status: state.status, stdout: state.order } },
    warn: (line) => warnings.push(line),
  }
  const check = (extra = {}) => staleSuiteLockClient({
    moduleUrl: 'file:///C:/Config/plugins/cache/workflow-toolbox/workflow-toolbox/old/bin/lib/suite-lock.mjs',
    ownOrderVersion: 3, argv: ['node', `${own}\\bin\\wt-suite-lock.mjs`, 'run', '--', 'true'],
    cwd: 'C:\\Project', env: {}, platform: 'win32', paths: path.win32, io, now: () => state.now,
    execPath: 'C:\\runtime\\node.exe', execArgv: [], ...extra,
  })
  return { own, target, state, probes, reads, warnings, check }
}

const cases = []
function test(name, run) { cases.push({ name, run }) }

test('T1 memoizes equal-order admissions and registry/manifest/closure reads', () => {
  const f = fixture()
  f.state.order = '3'
  assert.equal(f.check(), null)
  const reads = [...f.reads]
  assert.equal(f.check(), null)
  assert.equal(f.probes.length, 1, 'two admissions with unchanged identities must perform one probe')
  assert.deepEqual(f.reads, reads, 'unchanged inputs must not repeat registry, manifest or closure reads')
})

test('T1 memoizes unknown probe verdicts and their warning', () => {
  const f = fixture()
  f.state.status = 1
  assert.equal(f.check(), null)
  assert.equal(f.check(), null)
  assert.equal(f.probes.length, 1, 'an unknown verdict must also be memoized')
  assert.equal(f.warnings.length, 1, 'one warning per unchanged unknown verdict')
})

for (const input of ['registry', 'manifest']) for (const field of ['mtimeMs', 'size']) {
  test(`T1 invalidates on ${input} ${field} changes`, () => {
    const f = fixture()
    assert.equal(f.check({ ownOrderVersion: 4 }), null)
    assert.equal(f.check({ ownOrderVersion: 4 }), null)
    assert.equal(f.probes.length, 1, 'unchanged identities must be cached before invalidation')
    f.state[input][field] += 1
    f.state.order = '5'
    assert.equal(f.check({ ownOrderVersion: 4 })?.orderVersion, 5)
    assert.equal(f.probes.length, 2, 'changed identity must trigger a second probe')
  })
}

test('T1 invalidates when the effective install path changes', () => {
  const f = fixture()
  f.check()
  f.state.target = 'C:\\Other Install'
  f.state.registry.size += 1
  assert.equal(f.check()?.installPath, f.state.target)
  assert.equal(f.probes.length, 2)
})

test('T1 caches the verdict without freezing covered command arguments', () => {
  const f = fixture()
  const first = f.check()
  const second = f.check({ argv: ['node', `${f.own}\\bin\\wt-suite-lock.mjs`, 'run', '--', 'second'] })
  assert.notEqual(first?.command, second?.command)
  assert.match(second.command, /"second"$/)
  assert.equal(f.probes.length, 1, 'different covered arguments must reuse the currency verdict')
})

for (const file of ['bin/wt-suite-lock.mjs', 'bin/lib/suite-lock-order.mjs', 'bin/lib/suite-lock.mjs',
  'bin/wt-suite-lock-run.mjs', 'own/bin/lib/suite-lock-order.mjs']) {
  for (const field of ['mtimeMs', 'size', 'ino']) test(`R1 invalidates ${file} ${field}`, () => {
    const f = fixture(), ownFile = file.startsWith('own/')
    const executable = path.win32.join(ownFile ? f.own : f.target, ownFile ? file.slice(4) : file)
    const options = { argv: ['node', `${f.own}\\bin\\wt-suite-lock-run.mjs`, 'run'] }
    assert.equal(f.check(options)?.orderVersion, 4)
    const probes = f.probes.length
    f.state.files.set(executable, { [field]: field === 'size' ? 11 : 2 })
    f.state.order = '3'
    assert.equal(f.check(options), null, 'executable identity changes must discard the cached refusal')
    assert.equal(f.probes.length, probes + 2, 'changed executable identity must re-probe CLI and runner')
  })
}

test('R1 deletion of an enabled executable invalidates a cached refusal', () => {
  const f = fixture()
  assert.equal(f.check()?.orderVersion, 4)
  f.state.files.set(path.win32.join(f.target, 'bin/wt-suite-lock.mjs'), null)
  assert.equal(f.check(), null, 'a deleted enabled CLI must fail open on the next check')
  assert.equal(f.warnings.length, 1)
})

for (const [name, order, status] of [['refusal', '4', 0], ['admission', '3', 0], ['unknown', '4', 1]]) {
  test(`R1 expires a cached ${name} after 60 seconds`, () => {
    const f = fixture()
    f.state.order = order; f.state.status = status
    f.check()
    f.state.now = 59_999
    f.check()
    assert.equal(f.probes.length, 1, 'unchanged evidence should stay memoized before expiry')
    f.state.now = 60_000
    f.state.order = '5'; f.state.status = 0
    assert.equal(f.check()?.orderVersion, 5, 'a verdict must be refreshed at the 60-second boundary')
    assert.equal(f.probes.length, 2)
  })
}

test('T3 replacement starts with the injected absolute interpreter and carries execArgv', () => {
  const command = suiteLockReplacementCommand('/plugin/bin/entry', ['run', '--', 'true'], 'linux', {
    execPath: '/runtime dir/node', execArgv: ['--conditions=x', '--import', 'file:///loader%20dir/register.mjs'],
  })
  assert.equal(command, "'/runtime dir/node' '--conditions=x' '--import' 'file:///loader%20dir/register.mjs' '/plugin/bin/entry' 'run' '--' 'true'",
    'replacement must preserve the running interpreter and Node execution flags')
})

for (const entry of ['wt-suite-lock.mjs', 'wt-suite-lock-run.mjs']) {
  test(`T3 ${entry} probes use the injected interpreter and execArgv`, () => {
    const f = fixture(), flags = ['--conditions=x', '--import', 'file:///loader.mjs']
    f.check({ argv: ['node', `${f.own}\\bin\\${entry}`, 'run'], execPath: '/runtime/node', execArgv: flags })
    assert.equal(f.probes.length, entry === 'wt-suite-lock.mjs' ? 1 : 2)
    for (const probe of f.probes) {
      assert.equal(probe.command, '/runtime/node', 'probe must use the same interpreter as the replacement')
      assert.deepEqual(probe.args.slice(0, flags.length), flags, 'probe must preserve Node execution flags')
    }
  })
}

test('T6 labels the Windows replacement command with its shell', () => {
  const f = fixture()
  assert.match(f.check().command, /^cmd\.exe: /, 'Windows recovery commands must identify cmd.exe')
})

for (const argument of ['%', '!', '^', '"', '\n', '\r']) {
  test(`T6 still refuses proven staleness when cmd.exe cannot render ${JSON.stringify(argument)}`, () => {
    const f = fixture()
    const verdict = f.check({ argv: ['node', `${f.own}\\bin\\wt-suite-lock.mjs`, 'run', '--', argument] })
    assert.equal(verdict?.orderVersion, 4, 'unrenderable recovery must not discard positive stale-client evidence')
    assert.equal(verdict.command, null, 'unrenderable recovery must use restart-from-install guidance')
    assert.equal(f.warnings.length, 0, 'proven staleness is not an unknown currency verdict')
  })
}

export const currencyFixCases = cases

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let failures = 0
  for (const { name, run } of currencyFixCases) {
    try { run(); console.log(`PASS ${name}`) }
    catch (error) { failures++; console.error(`FAIL ${name}\n${error.stack}`) }
  }
  console.log(`${currencyFixCases.length} cases; ${failures} failed`)
  process.exitCode = failures ? 1 : 0
}
