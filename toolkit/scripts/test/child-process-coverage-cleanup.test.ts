import { expect, it } from 'vitest'
import { coverageSandbox } from '../../test-support/coverage-sandbox.js'

function fixture() {
  const box = coverageSandbox()
  box.files.mkdirSync('/work/.lane', { recursive: true })
  return box
}

function sibling(box: ReturnType<typeof fixture>, name: string, owner?: unknown) {
  const directory = `/work/.lane/child-coverage-${name}`
  box.files.mkdirSync(directory)
  if (owner !== undefined) box.files.writeFileSync(`${directory}/.owner`, JSON.stringify(owner))
  return directory
}

const record = (identity: string | null = null) => ({ version: 1, pid: 52, identity })

it('creates the missing lane parent before publishing the owner record', () => {
  const box = coverageSandbox()
  box.files.mkdirSync('/work')
  const instrument = box.enableChildProcessCoverage('/work', {})
  expect(box.entries.get('/work/.lane')?.kind).toBe('dir')
  expect(box.entries.get(`${instrument.directory}/.owner`)?.text).toBe('{"version":1,"pid":41,"identity":null}')
  expect(box.calls.filter(([name]) => name === 'mkdir').map(([, name]) => name)).toEqual([
    '/work', '/work/.lane', '/work/.lane/child-coverage-1',
  ])
})

it('removes a stale sibling with a dead owner when coverage initializes', async () => {
  const box = fixture()
  const directory = sibling(box, 'dead', record())
  box.proc.kill = () => { throw Object.assign(new Error('gone'), { code: 'ESRCH' }) }
  const provider = await box.initialize()
  provider.initialize({ config: { root: '/work' } })
  expect(box.entries.has(directory), 'dead-owner sibling must be removed at initialize').toBe(false)
})

it('keeps a sibling whose owner is still alive, even when the directory is old', () => {
  const box = fixture()
  const directory = sibling(box, 'live', record())
  box.entries.get(directory)!.mtimeMs = box.state.now - 7_200_000
  box.enableChildProcessCoverage('/work', {})
  expect(box.entries.has(directory), 'live-owner sibling must be kept').toBe(true)
  expect(box.calls).toContainEqual(['kill', 52, 0])
})

it.each([3_599_999, 3_600_000, 3_600_001])('removes an ownerless sibling only beyond one hour: %s ms', (age) => {
  const box = fixture()
  const directory = sibling(box, 'ownerless')
  box.entries.get(directory)!.mtimeMs = box.state.now - age
  box.enableChildProcessCoverage('/work', {})
  expect(box.entries.has(directory)).toBe(age <= 3_600_000)
})

it('does not mistake a reused live pid for the recorded owner', () => {
  const box = fixture()
  const directory = sibling(box, 'reused', record('linux:previous:100'))
  box.files.mkdirSync('/proc/52', { recursive: true })
  box.files.writeFileSync('/proc/52/stat', `52 (node) ${['S', ...Array.from({ length: 18 }, () => '0'), '200'].join(' ')}`)
  box.files.mkdirSync('/proc/sys/kernel/random', { recursive: true })
  box.files.writeFileSync('/proc/sys/kernel/random/boot_id', 'current\n')
  box.enableChildProcessCoverage('/work', {})
  expect(box.entries.has(directory), 'a different process identity must not protect a stale directory').toBe(false)
})

it('keeps old directories when their owner identity or metadata cannot be determined', () => {
  const box = fixture()
  const unknown = sibling(box, 'unknown', record())
  const corrupt = sibling(box, 'corrupt')
  box.files.writeFileSync(`${corrupt}/.owner`, 'incomplete metadata')
  for (const directory of [unknown, corrupt]) box.entries.get(directory)!.mtimeMs = box.state.now - 7_200_000
  box.enableChildProcessCoverage('/work', {})
  expect(box.entries.has(unknown), 'unknown PID incarnation must not be treated as dead').toBe(true)
  expect(box.entries.has(corrupt), 'unreadable owner metadata must not be treated as absent').toBe(true)
})

it('never follows sibling symlinks or deletes unrelated files and nested directories', () => {
  const box = fixture()
  box.entries.set('/work/.lane/child-coverage-link', { kind: 'link', text: '/target', mtimeMs: 0 })
  box.files.writeFileSync('/work/.lane/child-coverage-file', 'keep')
  box.files.mkdirSync('/work/.lane/other/child-coverage-nested', { recursive: true })
  const before = [...box.entries]
  box.enableChildProcessCoverage('/work', {})
  for (const [name, value] of before) expect(box.entries.get(name)).toEqual(value)
})

it('never follows a symlink used as an owner record', () => {
  const box = fixture()
  const directory = sibling(box, 'owner-link')
  box.files.writeFileSync('/owner-record', JSON.stringify(record()))
  box.proc.kill = () => { throw Object.assign(new Error('gone'), { code: 'ESRCH' }) }
  box.entries.set(`${directory}/.owner`, { kind: 'link', text: '/owner-record', mtimeMs: 0 })
  box.entries.get(directory)!.mtimeMs = box.state.now - 7_200_000
  box.enableChildProcessCoverage('/work', {})
  expect(box.entries.has(directory), 'symlink metadata must remain unknown rather than be followed').toBe(true)
  expect(box.entries.get(`${directory}/.owner`)?.kind).toBe('link')
  expect(box.entries.get('/owner-record')?.text).toBe('{"version":1,"pid":52,"identity":null}')
})

it('does not follow a symlink in place of the lane directory', () => {
  const box = fixture()
  box.files.mkdirSync('/target')
  box.entries.set('/work/.lane', { kind: 'link', text: '/target', mtimeMs: 0 })
  expect(() => box.enableChildProcessCoverage('/work', {})).toThrow(/symlink|directory/i)
  expect(box.calls.filter(([name]) => name === 'write')).toEqual([])
  expect([...box.entries.keys()].filter((name) => name.startsWith('/target/'))).toEqual([])
})

it.each(['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT'])('cleans on %s while retaining its signal exit outcome', (signal) => {
  const box = fixture()
  const instrument = box.enableChildProcessCoverage('/work', {})
  box.proc.emit(signal)
  expect(box.calls).toContainEqual(['kill', 41, signal])
  expect(box.entries.has(instrument.directory), `${signal} owner must remove its coverage directory`).toBe(false)
  expect(box.proc.listenerCount(signal)).toBe(0)
})

it('cleans on normal exit without changing a nonzero exit code', () => {
  const box = fixture()
  const instrument = box.enableChildProcessCoverage('/work', {})
  const outcomes: number[] = []
  box.proc.on('exit', (code) => outcomes.push(code))
  box.proc.emit('exit', 7)
  expect(outcomes).toEqual([7])
  expect(box.entries.has(instrument.directory), 'normal exit must remove its coverage directory').toBe(false)
})

it('preserves a pre-existing one-shot signal handler and its exit code', () => {
  const box = fixture()
  const outcomes: number[] = []
  box.proc.once('SIGTERM', () => { outcomes.push(17); box.proc.emit('exit', 17) })
  const instrument = box.enableChildProcessCoverage('/work', {})
  box.proc.emit('SIGTERM')
  expect(outcomes).toEqual([17])
  expect(box.entries.has(instrument.directory), 'handled signal must still clean coverage').toBe(false)
  expect(box.calls.filter(([name]) => name === 'kill')).toEqual([])
})

it('keeps coverage available when an application handles a signal and continues', () => {
  const box = fixture()
  const handled: string[] = []
  box.proc.on('SIGTERM', () => handled.push('handled'))
  const instrument = box.enableChildProcessCoverage('/work', {})
  box.proc.emit('SIGTERM')
  expect(handled).toEqual(['handled'])
  expect(box.entries.has(instrument.directory), 'a handled signal must not destroy an ongoing coverage run').toBe(true)
  box.proc.emit('exit', 0)
  expect(box.entries.has(instrument.directory)).toBe(false)
})

it('restores the environment and releases hooks after repeated explicit disable', () => {
  const box = fixture()
  const events = ['exit', 'SIGINT', 'SIGTERM', 'SIGHUP', 'newListener', 'removeListener']
  const counts = events.map((event) => box.proc.listenerCount(event))
  const env = { NODE_V8_COVERAGE: 'previous' }
  const instrument = box.enableChildProcessCoverage('/work', env)
  box.disableChildProcessCoverage(instrument)
  box.disableChildProcessCoverage(instrument)
  expect(env.NODE_V8_COVERAGE).toBe('previous')
  expect(events.map((event) => box.proc.listenerCount(event))).toEqual(counts)
})

it.each(['before', 'after'])('lets a sole-listener re-raising library registered %s coverage terminate', (order) => {
  const box = fixture()
  const library = () => { if (box.proc.listenerCount('SIGTERM') === 1) { box.proc.removeListener('SIGTERM', library); box.proc.emit('exit', 143) } }
  if (order === 'before') box.proc.on('SIGTERM', library)
  const instrument = box.enableChildProcessCoverage('/work', {})
  if (order === 'after') box.proc.on('SIGTERM', library)
  box.flush()
  expect(box.proc.listeners('SIGTERM')).toEqual([library])
  box.proc.emit('SIGTERM')
  expect(box.entries.has(instrument.directory), 'the SIGTERM run must remove its coverage directory').toBe(false)
})

it('cleans on normal exit even when an earlier exit listener ends the process', () => {
  const box = fixture()
  box.proc.on('exit', () => { throw new Error('application exit') })
  const instrument = box.enableChildProcessCoverage('/work', {})
  expect(() => box.proc.emit('exit', 7)).toThrow('application exit')
  expect(box.entries.has(instrument.directory), 'an earlier exit listener must not skip coverage cleanup').toBe(false)
})

it('collects a sibling whose pid belongs to another incarnation despite EPERM', () => {
  const box = fixture()
  const directory = sibling(box, 'foreign', record('linux:another-boot:1'))
  box.proc.kill = () => { throw Object.assign(new Error('denied'), { code: 'EPERM' }) }
  box.files.mkdirSync('/proc/52', { recursive: true })
  box.files.writeFileSync('/proc/52/stat', `52 (node) ${['S', ...Array.from({ length: 18 }, () => '0'), '2'].join(' ')}`)
  box.files.mkdirSync('/proc/sys/kernel/random', { recursive: true })
  box.files.writeFileSync('/proc/sys/kernel/random/boot_id', 'current')
  box.enableChildProcessCoverage('/work', {})
  expect(box.entries.has(directory), 'EPERM on a reused pid must still compare the process identity').toBe(false)
})

it.each([undefined, '', 'previous'])('restores the default environment value %s', (previous) => {
  const box = fixture()
  if (previous !== undefined) box.proc.env.NODE_V8_COVERAGE = previous
  const instrument = box.enableChildProcessCoverage('/work')
  expect(box.proc.env.NODE_V8_COVERAGE).toBe('/work/.lane/child-coverage-1')
  expect(JSON.parse(box.entries.get(`${instrument.directory}/.owner`)!.text)).toEqual({ version: 1, pid: 41, identity: null })
  expect(box.calls.filter(([name]) => ['write', 'rename'].includes(String(name)))).toEqual([
    ['write', '/work/.lane/child-coverage-1/.owner.tmp', '{"version":1,"pid":41,"identity":null}', { flag: 'wx', mode: 384 }],
    ['rename', '/work/.lane/child-coverage-1/.owner.tmp', '/work/.lane/child-coverage-1/.owner'],
  ])
  box.disableChildProcessCoverage(instrument)
  expect(box.proc.env.NODE_V8_COVERAGE).toBe(previous)
  expect(Object.hasOwn(box.proc.env, 'NODE_V8_COVERAGE')).toBe(previous !== undefined)
})
