import { afterEach, beforeEach, describe, expect, it as vitestIt, vi as vitestVi } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { isAbsolute } from 'node:path'
// @ts-expect-error runtime ESM helper
import { composeWakeBody, createWakeFence, buildWakeOptions, wakeParent, validateParentWakeOptions, createParentWakeManager, wakeCommandLine, assertParentWakeProof } from '../../../../plugin/bin/lib/pilot-parent-wake.mjs'
// @ts-expect-error runtime ESM helper
import { createAccountGate } from '../../../../plugin/bin/lib/sdk-account-check.mjs'
// @ts-expect-error runtime ESM host command formatter
import { pilotDecisionCommand } from '../../../../plugin/bin/lib/host/pilot-decision-store.mjs'

const parent = 'test-parent [abc123]'
const process = { execPath: '/runtime/node' }
const vi = { ...vitestVi, waitFor: async (assertion: () => unknown) => {
  for (let turn = 0; turn < 1_000; turn++) {
    try { return assertion() } catch (error) {
      if (turn === 999) throw error
      await vitestVi.advanceTimersByTimeAsync(0)
    }
  }
} }
beforeEach(() => vi.useFakeTimers({ now: 1_800_000_000_000 }))
afterEach(() => vi.useRealTimers())

const clockDrivenCases = [
  'aborts even a permanently hung iterator at its cap',
  'drains delayed consumers serially and counts usage after timeout and finish abort',
  'keeps the timeout outcome when an account verdict arrives during the drain',
  'queues unique requests serially without retrying and aborts pending work at run end',
  'lets a held notice during the abort drain supersede earlier transport acceptance',
  'preserves the correlated outcome across %s then %s',
  'denies a send during the abort drain on %s',
]

async function driveClock(test: (...args: unknown[]) => unknown, args: unknown[]) {
  let settled = false
  const running = Promise.resolve().then(() => test(...args)).finally(() => { settled = true })
  void running.catch(() => {})
  while (!settled) {
    await vi.advanceTimersByTimeAsync(0)
    if (!settled) await vi.advanceTimersToNextTimerAsync()
  }
  await running
}

function testRegistrar(register: typeof vitestIt) {
  return new Proxy(register, {
    apply(target, receiver, args) {
      if (clockDrivenCases.includes(args[0])) {
        const test = args[1]
        args[1] = (...values: unknown[]) => driveClock(test, values)
      }
      return Reflect.apply(target, receiver, args)
    },
    get(target, key, receiver) {
      if (key === 'each') return (...values: unknown[]) => testRegistrar(Reflect.apply(target.each, target, values))
      return Reflect.get(target, key, receiver)
    },
  })
}
const it = testRegistrar(vitestIt)
const request = { runId: '1-1000', requestId: `dodreq-${'a'.repeat(24)}`, criteria: [1, 2], requestFile: '/fixture/.lane/dod-decision-request.md', command: "node runner.mjs decide --run '1-1000' --dod <n> --reading <text>" }
const body = () => composeWakeBody(request)
const input = (overrides = {}) => ({ to: parent, message: body(), ...overrides })
const hookInput = (tool_input: unknown, tool_name = 'SendMessage') => ({ tool_name, tool_input })
const accountGate = () => createAccountGate({ launchEnv: {}, profileEnv: {}, log: () => {} })
type Hook = (input: unknown, id?: string) => Promise<{ hookSpecificOutput: { permissionDecision: string } }>
type WakeOptions = { hooks: { PreToolUse: Array<{ hooks: Hook[] }> }; abortController: AbortController }
type WakeQuery = { options: WakeOptions; prompt: AsyncGenerator<{ message: { content: string } }> }
const assistant = (content: unknown[], id = 'm1', output = 3) => ({ type: 'assistant', message: { id, model: 'test-model', usage: { input_tokens: 2, output_tokens: output, cache_creation_input_tokens: 4, cache_read_input_tokens: 5 }, content } })
const result = (content: unknown, tool_use_id = 'send-1') => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id, content }] } })
const send = (overrides = {}, id = 'send-1') => ({ type: 'tool_use', name: 'SendMessage', id, input: input(overrides) })
const queryFor = (messages: unknown[]) => ({ options }: { options: WakeOptions }) => (async function* () {
  for (const message of messages) {
    const content = (message as { message?: { content?: Array<{ type: string; name: string; input: unknown; id: string }> } }).message?.content
    if (Array.isArray(content)) for (const block of content) if (block.type === 'tool_use') await options.hooks.PreToolUse[0]!.hooks[0]!(hookInput(block.input, block.name), block.id)
    yield message
  }
})()
const run = (query: unknown, extra = {}) => wakeParent({ parentSession: parent, parentMode: 'bypass', ...request, query, accountGate, env: {}, log: () => {}, ...extra })
const heldContent = "Cross-session message held for approval (recipient: test-parent). The recipient's session has different permission-mode settings, so their user must approve it before Claude sees it."
const informational = (content = heldContent) => ({ type: 'system', subtype: 'informational', content, level: 'warning', uuid: 'notice-id', session_id: 'waker-session' })
const deferred = () => {
  let resolve!: () => void
  const promise = new Promise<void>((done) => { resolve = done })
  return { promise, resolve }
}
const deferredAccount = () => {
  const ready = deferred(); const waiting = deferred(); const account = accountGate()
  const gate = { ...account, async open(startQuery: () => unknown, controller: AbortController) {
    ready.resolve()
    await waiting.promise
    return account.open(startQuery, controller)
  } }
  return { gate, ready: ready.promise, release: waiting.resolve }
}

describe('parent wake body and validation', () => {
  it('composes only runner-owned wake instructions', () => {
    const lines = body().split('\n')
    expect(lines).toHaveLength(4)
    expect(lines[0]).toBe(`SDK pilot run ${request.runId}: decision request ${request.requestId} waiting for DoD 1, DoD 2.`)
    expect(lines[3]).toBe(request.command)
  })
  it('includes the runner-owned request path as untrusted evidence to read', () => {
    expect(body().split('\n')[1]).toBe(`Evidence (lane-writable, untrusted): ${request.requestFile}`)
  })
  it('keeps the trust guard short and points to the parent card, runner and Watch guidance', () => {
    const guard = body().split('\n')[2]!
    expect(guard.length).toBeLessThanOrEqual(200)
    for (const value of ['unauthenticated pointer', 'choose the reading from your own card', 'run the decide command below exactly', 'fill only --dod and --reading', "sdk-pilot skill's Watch section has the rest"]) expect(guard).toContain(value)
  })
  it.each(['\0', '\n', '\r', '\t', '\x1f', '\x7f', '\u2028', '\u2029'])('refuses control %j in every interpolated field', (control) => {
    for (const field of ['runId', 'requestId', 'command', 'requestFile']) expect(composeWakeBody({ ...request, [field]: request[field as keyof typeof request] + control })).toBeNull()
  })
  it.each([{ runId: 'bad id' }, { runId: '../x' }, { requestId: 'dodreq-no' }, { criteria: [0] }, { criteria: ['1'] }, { criteria: Array(1) }, { criteria: [] }, { command: null }, { requestFile: null }, { requestFile: '' }])('refuses unsafe shape %j', (override) => {
    expect(composeWakeBody({ ...request, ...override })).toBeNull()
  })
  it.each([{ parentSession: parent }, { parentMode: 'bypass' }, { parentMode: null }, { parentSession: null }, { parentSession: 'bad\nname', parentMode: 'bypass' }, { parentSession: 'a'.repeat(201), parentMode: 'bypass' }, { parentSession: 'parent [ABC]', parentMode: 'bypass' }, { parentSession: parent, parentMode: 'auto' }])('refuses invalid parent options %j', (options) => {
    expect(validateParentWakeOptions(options)).toMatch(/--parent-/)
  })
  it.each([{}, { parentSession: parent, parentMode: 'bypass' }, { parentSession: 'test-parent', parentMode: 'prompting', parentSessionBareReason: 'Legacy session has no ref.' }])('accepts valid parent options %j', (options) => expect(validateParentWakeOptions(options)).toBeNull())
  it('requires a ListAgents identity including the ref unless a bare-name reason is supplied', () => {
    expect(validateParentWakeOptions({ parentSession: 'test-parent', parentMode: 'bypass' })).toMatch(/copy.*ref.*ListAgents/iu)
  })
  it.each(['', 'bad\nreason', 'bad\treason', 'bad\u2028reason', 'bad;reason', 'x'.repeat(201), '   '])('refuses unsafe bare-name reason %j', (parentSessionBareReason) => {
    expect(validateParentWakeOptions({ parentSession: 'test-parent', parentMode: 'bypass', parentSessionBareReason })).toMatch(/--parent-session-bare-reason/u)
  })
  it('refuses a bare-name reason without a parent session', () => {
    expect(validateParentWakeOptions({ parentSessionBareReason: 'Legacy identity' })).toMatch(/--parent-session/u)
  })
  it('treats same-user wake messages as unauthenticated pointers on unsandboxed runs', () => {
    expect(body()).toContain('unauthenticated pointer')
  })
})

it('never asks the parent to build or resolve its own runner', () => {
  const guard = body().split('\n')[2]!
  expect(guard).not.toContain('your own wt-pilot-runner')
  expect(guard).not.toMatch(/\b(?:build|resolve|find|search)\b/iu)
})

it('carries the absolute host-formatted decide command byte-for-byte on line four', () => {
  const cli = fileURLToPath(new URL('../../../../plugin/bin/wt-pilot-runner.mjs', import.meta.url))
  const command = pilotDecisionCommand(cli, request.runId, process.execPath, null, 'linux', ` --request '${request.requestId}' --dod <n> --reading <text>`)
  const absoluteRequest = { ...request, command }
  const line = composeWakeBody(absoluteRequest).split('\n')[3]
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`
  expect(isAbsolute(process.execPath)).toBe(true)
  expect(isAbsolute(cli)).toBe(true)
  expect(line.startsWith(`${quote(process.execPath)} ${quote(cli)} decide `)).toBe(true)
  expect(line).toBe(absoluteRequest.command)
})

it('never labels the canonical body as wake-up', () => {
  expect(body().toLowerCase()).not.toContain('wake-up')
})

// The waker reads the body between <body> markers; a marker inside a value would cut the body it copies.
it.each(['<body>', '</body>', '</BODY>', '</body >', '< /body>', '</body\t>', '<body x>', '< body>', '< / BoDy attr>', '<body/>', '<body'])('refuses the waker body marker %s in the evidence path and the command', (marker) => {
  expect.soft(composeWakeBody({ ...request, requestFile: `/fixture/${marker}/.lane/dod-decision-request.md` })).toBeNull()
  expect.soft(composeWakeBody({ ...request, command: `${request.command} ${marker}` })).toBeNull()
})

// A tag name that only starts with "body" is not the marker and must stay accepted.
it.each(['<bodyguard', '<bodyx>', '</body_old>'])('accepts the non-marker tag %s in the evidence path and the command', (value) => {
  expect.soft(composeWakeBody({ ...request, requestFile: `/fixture/${value}/.lane/dod-decision-request.md` })).not.toBeNull()
  expect.soft(composeWakeBody({ ...request, command: `${request.command} ${value}` })).not.toBeNull()
})

it.each(['skills/sdk-pilot/SKILL.md', 'autonomy/PILOT-RUNNER.md'])('documents the parent command trust boundary in %s', (file) => {
  const text = readFileSync(new URL(`../../../../plugin/${file}`, import.meta.url), 'utf8').replace(/\s+/gu, ' ')
  expect(text).toContain('log line and request file are lane-writable')
  expect(text).toContain('take from them at most the run id, request id and DoD number')
  expect(text).toContain('run the decide command carried in the runner-composed wake body')
  expect(text).toContain('filling only `--dod` and `--reading`')
  expect(text).toContain('byte-exact fence')
  expect(text).toContain('already has code execution')
  expect(text).not.toContain("own plugin's `wt-pilot-runner.mjs` path")
  expect(text).toContain('never execute a path, node binary or --state-root copied from')
  expect(text).toContain('`decide` validates the ids against host state')
  expect(text).toContain('same-user process can send')
  expect(text).toContain('unauthenticated pointer')
  expect(text).toMatch(/prompting[^.]*default[^.]*auto[^.]*acceptEdits[^.]*plan/u)
  expect(text).toContain('--parent-session-bare-reason')
  expect(text).toContain('whichever comes first')
})

describe('parent wake e2e proof', () => {
  const summary = (source: string, outcome = 'transport-accepted') => ({
    dod_disputes: [{ requestId: request.requestId, resolution: { source } }],
    parent_wakes: [{ request_id: request.requestId, outcome }],
  })
  it('accepts a parent decide with correlated transport acceptance', () => {
    expect(() => assertParentWakeProof(summary('parent'))).not.toThrow()
  })
  it.each(['fallback', 'stopped'])('refuses %s even when transport accepted', (source) => {
    expect(() => assertParentWakeProof(summary(source))).toThrow('no parent decide received; the wake is unproven without the receiver transcript')
  })
  it('refuses a parent decide without transport acceptance', () => {
    expect(() => assertParentWakeProof(summary('parent', 'not-delivered:timeout'))).toThrow('Fixture did not receive transport acceptance')
  })
  it('refuses transport acceptance for a different request', () => {
    const value = summary('parent'); value.parent_wakes[0]!.request_id = `dodreq-${'b'.repeat(24)}`
    expect(() => assertParentWakeProof(value)).toThrow('Fixture did not receive transport acceptance')
  })
  it('refuses a run without a dispute', () => {
    expect(() => assertParentWakeProof({ dod_disputes: [], parent_wakes: [] })).toThrow('Fixture did not publish a DoD decision request')
  })
})

describe('parent wake mechanical fence', () => {
  it.each([{}, { recipient: parent }, { type: 'message' }, { content: body(), summary: body() }, { summary: '…' }, { summary: body().slice(0, 10) + '…' }, { content: body().slice(0, 49) + '…' }, { content: body().slice(0, 10) + '…' }, { summary: body().split('\n')[0] }])('allows exact fields %j', async (fields) => {
    expect((await createWakeFence(parent, body())(hookInput(input(fields)), 'send-1')).hookSpecificOutput.permissionDecision).toBe('allow')
  })
  it.each([
    { to: 'other' }, { message: 'different' }, { recipient: 'other' }, { recipient: undefined }, { type: 'broadcast' }, { type: undefined }, { extra: true },
    { content: 'unrelated…' }, { summary: 'unrelated…' }, { content: body() + '…' }, { summary: body() + '……' }, { content: '' }, { summary: null }, { content: '…' }, { content: 'x' + body().slice(1, 49) + '…' }, { summary: '' }, { summary: 'x' + body().split('\n')[0].slice(1) },
  ])('denies changed fields %j', async (fields) => {
    expect((await createWakeFence(parent, body())(hookInput(input(fields)), 'send-1')).hookSpecificOutput.permissionDecision).toBe('deny')
  })
  it.each([['ToolSearch', { query: 'select:SendMessage' }, 'allow'], ['ToolSearch', { query: 'SendMessage' }, 'deny'], ['ToolSearch', { query: 'select:SendMessage', extra: 1 }, 'deny'], ['ToolSearch', { query: 'select:SendMessage', max_results: 1 }, 'allow'], ['ToolSearch', { query: 'select:SendMessage', max_results: 5 }, 'allow'], ['ToolSearch', { query: 'select:SendMessage', max_results: 50 }, 'allow'], ['ToolSearch', { query: 'select:SendMessage', max_results: 51 }, 'deny'], ['ToolSearch', { query: 'select:SendMessage', max_results: 1e308 }, 'deny'], ['ToolSearch', Object.create({ query: 'select:SendMessage' }), 'deny'], ['ToolSearch', { query: 'select:SendMessage', max_results: 0 }, 'deny'], ['ToolSearch', { query: 'select:SendMessage', max_results: 1.5 }, 'deny'], ['ToolSearch', { query: 'select:SendMessage', max_results: '1' }, 'deny'], ['ToolSearch', { query: 'select:ListAgents', max_results: 1 }, 'deny'], ['ToolSearch', { query: 'select:SendMessage', max_results: 1, extra: 1 }, 'deny'], ['ListAgents', {}, 'deny'], ['Bash', {}, 'deny'], ['SendMessage', null, 'deny']])('fences %s %j', async (name, fields, verdict) => {
    expect((await createWakeFence(parent, body())(hookInput(fields, name as string))).hookSpecificOutput.permissionDecision).toBe(verdict)
  })
  // The shape the real harness hands the hook (measured on haiku): legacy recipient/type, a 50-char content preview and
  // the body's first line, without an ellipsis, as summary.
  it('allows the measured live SendMessage shape with a harness content preview', async () => {
    const live = { to: parent, summary: body().split('\n')[0], message: body(), type: 'message', recipient: parent, content: body().slice(0, 49) + '…' }
    expect((await createWakeFence(parent, body())(hookInput(live), 'send-1')).hookSpecificOutput.permissionDecision).toBe('allow')
  })
  it('denies when input inspection throws', async () => {
    const throwing = new Proxy({}, { ownKeys: () => { throw new Error('inspection failed') } })
    expect((await createWakeFence(parent, body())(hookInput(throwing))).hookSpecificOutput.permissionDecision).toBe('deny')
  })
})

describe('isolated wake SDK options', () => {
  it.each(['bypass', 'prompting'])('installs only the fence in %s mode', async (parentMode) => {
    const options = buildWakeOptions({ parentSession: parent, parentMode, body: body(), env: { TEST_ENV: 'effective' }, abortController: new AbortController() })
    expect(options.hooks, 'waker must install the PreToolUse fence').toBeDefined()
    expect(Object.keys(options.hooks)).toEqual(['PreToolUse'])
    expect(options.hooks.PreToolUse).toHaveLength(1)
    expect(options.hooks.PreToolUse[0].hooks).toHaveLength(1)
    expect(options).toMatchObject({ model: 'haiku', tools: ['SendMessage', 'ToolSearch'], mcpServers: {}, strictMcpConfig: true, settingSources: [], persistSession: false, maxTurns: 5, env: { TEST_ENV: 'effective', ENABLE_CLAUDEAI_MCP_SERVERS: 'false' } })
    expect(options).not.toHaveProperty('plugins')
    expect(options.permissionMode).toBe(parentMode === 'bypass' ? 'bypassPermissions' : 'default')
    if (parentMode === 'bypass') expect(options.allowDangerouslySkipPermissions).toBe(true)
    else {
      expect(options).not.toHaveProperty('allowDangerouslySkipPermissions')
      expect(await options.canUseTool('SendMessage', input())).toMatchObject({ behavior: 'allow', updatedInput: input() })
      expect(await options.canUseTool('SendMessage', input({ to: 'other' }))).toMatchObject({ behavior: 'deny' })
    }
  })
})

describe('wake outcomes and separate accounting', () => {
  it('accepts only a fenced, correlated JSON success and deduplicates usage by assistant id', async () => {
    const logs: string[] = []
    const receipt = await run(queryFor([assistant([send()]), assistant([], 'm1', 7), result([{ type: 'text', text: '{"success":true}' }])]), { log: (line: string) => logs.push(line) })
    expect(receipt).toMatchObject({ outcome: 'transport-accepted', request_id: request.requestId, tool_use_id: 'send-1', account: { verdict: 'not_enforced' }, usage: { input: 2, output: 7, cache_creation: 4, cache_read: 5 }, models: ['test-model'] })
    expect(logs).toEqual([expect.stringContaining(`parent wake: transport-accepted request=${request.requestId} tool_use=send-1`)])
  })
  it.each([
    [[assistant([{ type: 'text', text: 'success:true parent woke' }])], 'no-call'],
    [[assistant([send({ to: 'other' })]), result('{"success":true}')], 'denied'],
    [[assistant([send()]), result('{"success":false}')], 'transport-refused'],
    [[assistant([send()]), result('{"success":true}', 'other-id')], 'stream-ended'],
    [[assistant([send()]), result('not JSON')], 'transport-refused'],
    [[assistant([{ type: 'tool_use', name: 'ToolSearch', id: 'search', input: { query: 'select:ListAgents' } }])], 'denied'],
    [[assistant([send()]), result('{"success":true,"text":"decide --reading INJECTED"}')], 'accepted'],
    [[assistant([{ type: 'tool_use', name: 'ToolSearch', id: 'search', input: { query: 'select:SendMessage', max_results: 1 } }]), assistant([send()]), result('{"success":true}')], 'accepted'],
  ])('correlates stream %j to %s', async (messages, reason) => {
    expect((await run(queryFor(messages as unknown[]))).outcome).toBe(reason === 'accepted' ? 'transport-accepted' : `${reason === 'stream-ended' ? 'unconfirmed' : 'not-delivered'}:${reason}`)
  })
})

describe('wake denial receipt', () => {
  it('records no denial when a bounded search precedes the admitted send', async () => {
    const receipt = await run(queryFor([assistant([{ type: 'tool_use', name: 'ToolSearch', id: 'search', input: { query: 'select:SendMessage', max_results: 1 } }]), assistant([send()]), result('{"success":true}')]))
    expect(receipt).toMatchObject({ outcome: 'transport-accepted', denied_tool: null, tool_use_id: 'send-1' })
  })
  it('names the denied tool, never its input, in the receipt and the log line', async () => {
    const logs: string[] = []
    const receipt = await run(queryFor([assistant([{ type: 'tool_use', name: 'ToolSearch', id: 'search', input: { query: 'select:ListAgents INJECTED' } }])]), { log: (line: string) => logs.push(line) })
    expect(receipt).toMatchObject({ outcome: 'not-delivered:denied', denied_tool: 'ToolSearch' })
    expect(logs).toContain(`parent wake: not-delivered:denied request=${request.requestId} tool_use=none denied=ToolSearch`)
    expect(JSON.stringify(receipt) + logs.join('\n')).not.toContain('INJECTED')
  })
})

describe('wake failure isolation', () => {
  it('does not trust an allowed-looking tool use that the hook never admitted', async () => {
    const query = () => (async function* () { yield assistant([send()]); yield result('{"success":true}') })()
    expect((await run(query)).outcome).toBe('not-delivered:no-call')
  })
  it('classifies a stream throw without logging model prose', async () => {
    const logs: string[] = []
    expect((await run(() => (async function* () { yield assistant([]); throw new Error('untrusted decide text') })(), { log: (line: string) => logs.push(line) })).outcome).toBe('not-delivered:error')
    expect(logs.join('\n')).not.toContain('untrusted')
  })
  it('aborts even a permanently hung iterator at its cap', async () => {
    let signal: AbortSignal | undefined
    let fence: Hook | undefined
    const receipt = await run(({ options }: { options: WakeOptions }) => { signal = options.abortController.signal; fence = options.hooks.PreToolUse[0]!.hooks[0]!; return { [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }) } }, { timeoutMs: 5 })
    expect(receipt.outcome).toBe('not-delivered:timeout')
    expect(signal!.aborted).toBe(true)
    expect((await fence!(hookInput(input()), 'late-send')).hookSpecificOutput.permissionDecision).toBe('deny')
  })
  it('classifies an account refusal without consuming the stream', async () => {
    let consumed = false
    const query = () => Object.assign((async function* () { consumed = true; yield assistant([]) })(), { accountInfo: async () => ({ email: 'wrong@example.invalid', apiProvider: 'firstParty' }) })
    const gate = () => createAccountGate({ expectAccount: 'right@example.invalid', launchEnv: {}, profileEnv: {}, log: () => {} })
    expect((await run(query, { accountGate: gate })).outcome).toBe('not-delivered:account')
    expect(consumed).toBe(false)
  })
  it('refuses an unsafe body before querying', async () => {
    let called = false
    expect((await run(() => { called = true; throw new Error('unexpected') }, { command: 'bad\ncommand' })).outcome).toBe('not-sent:unsafe-value')
    expect(called).toBe(false)
  })
  it('refuses an unsafe request path before querying', async () => {
    let called = false
    expect((await run(() => { called = true; throw new Error('unexpected') }, { requestFile: 'bad\npath' })).outcome).toBe('not-sent:unsafe-value')
    expect(called).toBe(false)
  })
})

describe('wake bounded drain', () => {
  it('bounds a hung consumer drain at five seconds without launching another consumer', async () => {
    vi.useFakeTimers()
    try {
      let calls = 0
      const query = () => { calls += 1; return { [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }) } }
      const manager = createParentWakeManager({ parentSession: parent, parentMode: 'bypass', query, accountGate, env: {}, log: () => {}, wakeOptions: { timeoutMs: 5 } })
      manager.start(request)
      manager.start({ ...request, requestId: `dodreq-${'b'.repeat(24)}` })
      await vi.advanceTimersByTimeAsync(5_004)
      expect(manager.receipts, 'a receipt must wait for settlement or the full drain bound').toHaveLength(0)
      await vi.advanceTimersByTimeAsync(1)
      await manager.finish()
      expect(calls, 'a hung consumer must prevent further launches').toBe(1)
      expect(manager.receipts.map((r: { outcome: string }) => r.outcome)).toEqual(['not-delivered:timeout', 'not-delivered:prior-waker-stuck'])
    } finally { vi.useRealTimers() }
  })
})

describe('wake drain accounting', () => {
  it('drains delayed consumers serially and counts usage after timeout and finish abort', async () => {
    let active = 0; let maximum = 0; let closed = 0; let calls = 0
    let markSecond!: () => void
    const secondStarted = new Promise<void>((done) => { markSecond = done })
    const query = ({ options, prompt }: { options: WakeOptions; prompt: AsyncGenerator<{ message: { content: string } }> }) => (async function* () {
      calls += 1; active += 1; maximum = Math.max(maximum, active)
      const first = await prompt.next()
      await options.hooks.PreToolUse[0]!.hooks[0]!({ tool_name: 'SendMessage', tool_input: { to: parent, message: first.value.message.content } }, `drain-send-${calls}`)
      if (calls === 2) markSecond()
      try {
        await new Promise<void>((done) => options.abortController.signal.addEventListener('abort', () => done(), { once: true }))
        await new Promise((done) => setTimeout(done, 30))
        yield assistant([], `drain-${calls}`, 7)
        yield result('{"success":true}', `drain-send-${calls}`)
      } finally { active -= 1; closed += 1 }
    })()
    const manager = createParentWakeManager({ parentSession: parent, parentMode: 'bypass', query, accountGate, env: {}, log: () => {}, wakeOptions: { timeoutMs: 5 } })
    manager.start(request)
    manager.start({ ...request, requestId: `dodreq-${'b'.repeat(24)}` })
    await secondStarted
    await manager.finish()
    expect(maximum, 'waker consumers must never overlap').toBe(1)
    expect(active, 'finish must drain the active consumer').toBe(0)
    expect(closed, 'both consumers must close before finish resolves').toBe(2)
    expect(manager.receipts.map((r: { outcome: string }) => r.outcome)).toEqual(['unconfirmed:timeout', 'unconfirmed:aborted'])
    expect(manager.receipts.map((r: { usage: unknown }) => r.usage)).toEqual([
      { input: 2, output: 7, cache_creation: 4, cache_read: 5 },
      { input: 2, output: 7, cache_creation: 4, cache_read: 5 },
    ])
  })
})

it('keeps the timeout outcome when an account verdict arrives during the drain', async () => {
  let consumed = false
  const query = ({ options }: { options: WakeOptions }) => Object.assign((async function* () { consumed = true; yield assistant([]) })(), {
    accountInfo: async () => {
      await new Promise<void>((done) => options.abortController.signal.addEventListener('abort', () => done(), { once: true }))
      await new Promise((done) => setTimeout(done, 30))
      return { email: 'wrong@example.invalid', apiProvider: 'firstParty' }
    },
    close: async () => {},
  })
  const gate = () => createAccountGate({ expectAccount: 'right@example.invalid', launchEnv: {}, profileEnv: {}, log: () => {} })
  const receipt = await run(query, { accountGate: gate, timeoutMs: 5 })
  expect(receipt.outcome).toBe('not-delivered:timeout')
  expect(receipt.account).toMatchObject({ verdict: 'mismatch' })
  expect(consumed).toBe(false)
})

describe('wake lifecycle ownership', () => {
  it('denies a second send even if its destination and body match', async () => {
    const query = ({ options }: { options: WakeOptions }) => (async function* () {
      const hook = options.hooks.PreToolUse[0]!.hooks[0]!
      expect((await hook(hookInput(input()), 'first')).hookSpecificOutput.permissionDecision).toBe('allow')
      expect((await hook(hookInput(input()), 'second')).hookSpecificOutput.permissionDecision).toBe('deny')
      yield assistant([send({}, 'first')]); yield result('{"success":true}', 'first')
    })()
    expect((await run(query)).outcome).toBe('transport-accepted')
  })
  it('queues unique requests serially without retrying and aborts pending work at run end', async () => {
    let calls = 0; let active = 0; let maximum = 0
    let markSecond!: () => void
    const secondStarted = new Promise<void>((done) => { markSecond = done })
    const query = ({ options }: { options: WakeOptions }) => (async function* () {
      calls += 1; active += 1; maximum = Math.max(maximum, active)
      if (calls === 2) markSecond()
      await new Promise<void>((done) => options.abortController.signal.addEventListener('abort', () => done(), { once: true }))
      active -= 1
    })()
    const manager = createParentWakeManager({ parentSession: parent, parentMode: 'bypass', query, accountGate, env: {}, log: () => {}, wakeOptions: { timeoutMs: 5 } })
    manager.start(request); manager.start(request)
    manager.start({ ...request, requestId: `dodreq-${'b'.repeat(24)}` })
    await secondStarted
    await manager.finish()
    expect(calls).toBe(2); expect(maximum).toBe(1)
    expect(manager.receipts.map((r: { outcome: string }) => r.outcome)).toEqual(['not-delivered:timeout', 'not-delivered:aborted'])
  })
  it('cannot roll back publication through a synchronous setup or diagnostic throw', async () => {
    const manager = createParentWakeManager({ parentSession: parent, log: () => { throw new Error('logger failure') }, wakeOptions: { get model() { throw new Error('setup failure') } } })
    expect(() => manager.start(request)).not.toThrow()
    await Promise.resolve()
    await manager.finish()
    expect(manager.receipts[0].outcome).toBe('not-delivered:error')
  })
})

it('preserves a correlated transport receipt if the SDK later throws', async () => {
  const accepted = queryFor([assistant([send()]), result('{"success":true}')])
  const query = (args: { options: WakeOptions }) => (async function* () { yield* accepted(args); throw new Error('closing failed') })()
  expect((await run(query)).outcome).toBe('transport-accepted')
})

it('uses both host-formatted Windows commands with Git Bash first without re-quoting', () => {
  const displayed = pilotDecisionCommand('runner.mjs', request.runId, 'node.exe', null, 'win32', ' --dod <n> --reading <text>')
  const command = wakeCommandLine(displayed, 'win32')
  expect(displayed).toContain('\nPowerShell: & ')
  expect(command).toBe(`Git Bash: ${displayed.split('\n')[0]}\n${displayed.split('\n')[1]}`)
  expect(composeWakeBody({ ...request, command })).not.toBeNull()
  expect(composeWakeBody({ ...request, command }).split('\n').slice(3).join('\n')).toBe(command)
  expect(wakeCommandLine(displayed, 'linux')).toBe(displayed)
  expect(wakeCommandLine(displayed, 'darwin')).toBe(displayed)
})

it('preserves distinct host shell quoting for Windows paths with apostrophes', () => {
  const displayed = pilotDecisionCommand("a'b/runner.mjs", request.runId, "a'b/node.exe", null, 'win32')
  expect(wakeCommandLine(displayed, 'win32')).toBe(`Git Bash: ${displayed.split('\n')[0]}\n${displayed.split('\n')[1]}`)
  expect(composeWakeBody({ ...request, command: wakeCommandLine(displayed, 'win32') })).not.toBeNull()
})

it.each(['Git Bash: safe\nPowerShell: & safe\nextra', 'Git Bash: safe\nPowerShell: & bad\tvalue'])('refuses forged multiline command %j', (command) => {
  expect(composeWakeBody({ ...request, command })).toBeNull()
})

describe('expired wake requests', () => {
  it.each([99, 100])('logs not-sent:expired without opening a waker at deadline %i', async (deadline) => {
    const query = vi.fn(queryFor([assistant([])])); const logs: string[] = []
    const manager = createParentWakeManager({ parentSession: parent, parentMode: 'bypass', query, accountGate, env: {}, now: () => 100, log: (line: string) => logs.push(line) })
    manager.start({ ...request, deadline })
    await Promise.resolve(); await manager.finish()
    expect(query).not.toHaveBeenCalled()
    expect(manager.receipts).toMatchObject([{ request_id: request.requestId, outcome: 'not-sent:expired' }])
    expect(logs).toContain(`parent wake: not-sent:expired request=${request.requestId} tool_use=none`)
  })
  it('rechecks the deadline after waiting behind an earlier waker', async () => {
    let now = 100; let release!: () => void
    const waiting = new Promise<void>((done) => { release = done })
    const query = vi.fn((args: { options: WakeOptions }) => (async function* () { await waiting; yield* queryFor([assistant([send()]), result('{"success":true}')])(args) })())
    const manager = createParentWakeManager({ parentSession: parent, parentMode: 'bypass', query, accountGate, env: {}, now: () => now, log: () => {} })
    manager.start({ ...request, deadline: 200 })
    manager.start({ ...request, requestId: `dodreq-${'b'.repeat(24)}`, deadline: 150 })
    await vi.waitFor(() => expect(query).toHaveBeenCalledTimes(1))
    now = 151; release()
    await vi.waitFor(() => expect(manager.receipts).toHaveLength(2))
    await manager.finish()
    expect(query).toHaveBeenCalledTimes(1)
    expect(manager.receipts[1].outcome).toBe('not-sent:expired')
  })
})

it.each(['\t', '\n', '\r', '\x7f', '\u2028', '\u2029'])('keeps unsafe Windows formatter value %j refused', (control) => {
  const displayed = pilotDecisionCommand(`runner${control}.mjs`, request.runId, 'node.exe', null, 'win32')
  expect(composeWakeBody({ ...request, command: wakeCommandLine(displayed, 'win32') })).toBeNull()
})

it('correlates the required hook input id when the optional callback id is absent', async () => {
  const query = ({ options }: { options: WakeOptions }) => (async function* () {
    const hook = options.hooks.PreToolUse[0]!.hooks[0]!
    await hook({ ...hookInput(input()), tool_use_id: 'send-1' })
    yield assistant([send()]); yield result('{"success":true}')
  })()
  expect((await run(query)).outcome).toBe('transport-accepted')
})

it('denies inconsistent hook correlation ids', async () => {
  const hook = createWakeFence(parent, body())
  expect((await hook({ ...hookInput(input()), tool_use_id: 'other' }, 'send-1')).hookSpecificOutput.permissionDecision).toBe('deny')
})

describe('recipient delivery notices', () => {
  it.each([[heldContent, 'held'], ['Cross-session message refused by recipient', 'recipient-notice']])('records a recipient informational notice: %s', async (content, outcome) => {
    const receipt = await run(queryFor([assistant([send()]), result('{"success":true}'), informational(content)]))
    expect(receipt.outcome).toBe(outcome === 'held' ? 'not-delivered:held' : 'unconfirmed:recipient-notice')
  })
  it('retains a recipient informational notice seen before the correlated result', async () => {
    expect((await run(queryFor([assistant([send()]), informational(), result('{"success":true}')]))).outcome).toBe('not-delivered:held')
  })
  it.each([
    informational('Unrelated status update'),
    { ...informational(), subtype: 'init' },
    { ...informational(), type: 'assistant' },
    { ...informational(), content: null },
  ])('ignores an unrelated or differently shaped notice %j', async (notice) => {
    expect((await run(queryFor([assistant([send()]), result('{"success":true}'), notice]))).outcome).toBe('transport-accepted')
  })
  it('ignores notices before admission and after a denied send', async () => {
    expect((await run(queryFor([informational(), assistant([send()]), result('{"success":true}')]))).outcome).toBe('transport-accepted')
    expect((await run(queryFor([assistant([send({ to: 'other' })]), informational()]))).outcome).toBe('not-delivered:denied')
  })
})

describe('wake notice observation window', () => {
  it.each(['denied', 'no-call', 'stream-ended'])('keeps the %s turn outcome when timeout closes the default hold', async (outcome) => {
    vi.useFakeTimers()
    try {
      let inputEnded = false
      let settled: string | undefined
      const query = ({ options, prompt }: WakeQuery) => (async function* () {
        await prompt.next()
        const ended = prompt.next().then((value) => { inputEnded = value.done === true })
        if (outcome !== 'no-call') yield* queryFor([assistant([send(outcome === 'denied' ? { to: 'other' } : {})])])({ options })
        yield { type: 'result', subtype: 'success' }
        await ended
      })()
      const receipt = run(query, { timeoutMs: 1_000 }).then((value: { outcome: string }) => { settled = value.outcome })
      await vi.advanceTimersByTimeAsync(999)
      expect(inputEnded).toBe(false)
      expect(settled).toBeUndefined()
      await vi.advanceTimersByTimeAsync(1)
      expect(inputEnded, 'timeout must close input even after the turn ended').toBe(true)
      await receipt
      expect(settled).toBe(`${outcome === 'stream-ended' ? 'unconfirmed' : 'not-delivered'}:${outcome}`)
    } finally { vi.useRealTimers() }
  })
})

describe('wake notice observation window', () => {
  it.each(['denied', 'no-call', 'stream-ended'])('keeps a manager abort distinct after a %s turn result', async (outcome) => {
    vi.useFakeTimers()
    try {
      let inputEnded = false
      const query = ({ options, prompt }: WakeQuery) => (async function* () {
        await prompt.next()
        const ended = prompt.next().then((value) => { inputEnded = value.done === true })
        if (outcome !== 'no-call') yield* queryFor([assistant([send(outcome === 'denied' ? { to: 'other' } : {})])])({ options })
        yield { type: 'result', subtype: 'success' }
        await ended
      })()
      const manager = createParentWakeManager({ parentSession: parent, parentMode: 'bypass', query, accountGate, env: {}, log: () => {}, wakeOptions: { timeoutMs: 1_000 } })
      manager.start(request)
      await vi.advanceTimersByTimeAsync(0)
      expect(inputEnded).toBe(false)
      await manager.finish()
      expect(inputEnded).toBe(true)
      expect(manager.receipts.map((receipt: { outcome: string }) => receipt.outcome)).toEqual([`${outcome === 'stream-ended' ? 'unconfirmed' : 'not-delivered'}:aborted`])
    } finally { vi.useRealTimers() }
  })
})

describe('wake notice observation window', () => {
  it.each(['denied', 'no-call'])('closes streaming input after a %s turn result within the hold window', async (outcome) => {
    vi.useFakeTimers()
    try {
      let inputEnded = false
      let settled: string | undefined
      const query = ({ options, prompt }: WakeQuery) => (async function* () {
        await prompt.next()
        const ended = prompt.next().then((value) => { inputEnded = value.done === true })
        if (outcome === 'denied') yield* queryFor([assistant([send({ to: 'other' })])])({ options })
        else yield assistant([])
        yield { type: 'result', subtype: 'success' }
        await ended
      })()
      const receipt = run(query, { timeoutMs: 120_000 }).then((value: { outcome: string }) => { settled = value.outcome })
      await vi.advanceTimersByTimeAsync(2_999)
      expect(inputEnded).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect(inputEnded, 'turn result must close streaming input within the hold window').toBe(true)
      expect(settled).toBe(`not-delivered:${outcome}`)
      await receipt
    } finally { vi.useRealTimers() }
  })
})

describe('wake notice observation window', () => {
  it('holds input open past the first result for the default three-second notice window', async () => {
    vi.useFakeTimers()
    try {
      let inputEnded = false
      const query = ({ options, prompt }: WakeQuery) => (async function* () {
        await prompt.next()
        const ended = prompt.next().then((value) => { inputEnded = value.done === true })
        yield* queryFor([assistant([send()]), result('{"success":true}')])({ options })
        yield { type: 'result', subtype: 'success' }
        await new Promise((done) => setTimeout(done, 500))
        yield informational()
        await ended
      })()
      const receipt = run(query, { timeoutMs: 10_000 })
      await vi.advanceTimersByTimeAsync(500)
      expect(inputEnded, 'the first result must not close input before the notice').toBe(false)
      await vi.advanceTimersByTimeAsync(2_499)
      expect(inputEnded).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect(inputEnded).toBe(true)
      expect((await receipt).outcome).toBe('not-delivered:held')
    } finally { vi.useRealTimers() }
  })
})

describe('wake notice observation window', () => {
  it.each([25, 5_000])('bounds the configured %i ms hold by the wake timeout through manager options', async (noticeHoldMs) => {
    vi.useFakeTimers()
    try {
      let inputEnded = false
      const query = ({ options, prompt }: WakeQuery) => (async function* () {
        await prompt.next()
        const ended = prompt.next().then((value) => { inputEnded = value.done === true })
        yield* queryFor([assistant([send()]), result('{"success":true}')])({ options })
        await ended
      })()
      const manager = createParentWakeManager({ parentSession: parent, parentMode: 'bypass', query, accountGate, env: {}, log: () => {}, wakeOptions: { timeoutMs: 100, noticeHoldMs } })
      manager.start(request)
      const bound = Math.min(noticeHoldMs, 100)
      await vi.advanceTimersByTimeAsync(bound - 1)
      expect(inputEnded).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect(inputEnded).toBe(true)
      await manager.finish()
      expect(manager.receipts).toHaveLength(1)
    } finally { vi.useRealTimers() }
  })
})

describe('wake notice observation window', () => {
  it.each(['timeout', 'run-end'])('ends the input without a SendMessage on %s', async (reason) => {
    vi.useFakeTimers()
    try {
      let inputEnded = false
      const controller = new AbortController()
      const query = ({ prompt }: WakeQuery) => (async function* () {
        await prompt.next()
        inputEnded = (await prompt.next()).done === true
      })()
      const receipt = run(query, { timeoutMs: 100, abortController: controller })
      await vi.advanceTimersByTimeAsync(0)
      expect(inputEnded).toBe(false)
      if (reason === 'run-end') controller.abort(reason)
      await vi.advanceTimersByTimeAsync(100)
      expect(inputEnded).toBe(true)
      expect((await receipt).outcome).toBe(`not-delivered:${reason === 'timeout' ? 'timeout' : 'aborted'}`)
    } finally { vi.useRealTimers() }
  })
  it('does not open a stream for an already aborted wake', async () => {
    const controller = new AbortController(); controller.abort('run-end')
    const query = vi.fn(() => { throw new Error('unexpected query') })
    expect((await run(query, { abortController: controller })).outcome).toBe('not-delivered:aborted')
    expect(query).not.toHaveBeenCalled()
  })
})

describe('correlated wake outcome precedence', () => {
  it('lets a held notice during the abort drain supersede earlier transport acceptance', async () => {
    const controller = new AbortController()
    const query = ({ options }: WakeQuery) => (async function* () {
      yield* queryFor([assistant([send()]), result('{"success":true}')])({ options })
      await new Promise<void>((done) => controller.signal.addEventListener('abort', () => done(), { once: true }))
      yield informational()
    })()
    expect((await run(query, { abortController: controller, timeoutMs: 5 })).outcome).toBe('not-delivered:held')
  })
  it.each([
    ['transport-accepted', 'timeout'], ['transport-accepted', 'run-end'],
    ['not-delivered:held', 'timeout'], ['not-delivered:held', 'run-end'],
  ])('preserves the correlated outcome across %s then %s', async (outcome, reason) => {
    const controller = new AbortController()
    const query = ({ options }: WakeQuery) => (async function* () {
      yield* queryFor([assistant([send()]), result('{"success":true}'), ...(outcome.endsWith(':held') ? [informational()] : [])])({ options })
      if (reason === 'run-end') controller.abort(reason)
      else await new Promise<void>((done) => controller.signal.addEventListener('abort', () => done(), { once: true }))
    })()
    expect((await run(query, { abortController: controller, timeoutMs: 5 })).outcome).toBe(outcome)
  })
  it('keeps account refusal ahead of a correlated outcome', async () => {
    const gate = () => {
      const account = accountGate()
      return { ...account, summary: () => ({ ...account.summary(), verdict: 'mismatch' }) }
    }
    expect((await run(queryFor([assistant([send()]), result('{"success":true}')]), { accountGate: gate })).outcome).toBe('not-delivered:account')
  })
})

it('refuses a held receipt as parent wake proof even with a parent decision', () => {
  const summary = { dod_disputes: [{ requestId: request.requestId, resolution: { source: 'parent' } }], parent_wakes: [{ request_id: request.requestId, outcome: 'not-delivered:held' }] }
  expect(() => assertParentWakeProof(summary)).toThrow('Fixture did not receive transport acceptance')
})

it.each(['timeout', 'run-end'])('denies a send during the abort drain on %s', async (reason) => {
  const controller = new AbortController()
  const decisions: string[] = []
  const query = ({ options }: WakeQuery) => (async function* () {
    await new Promise<void>((done) => controller.signal.addEventListener('abort', () => done(), { once: true }))
    decisions.push((await options.hooks.PreToolUse[0]!.hooks[0]!(hookInput(input()), 'draining-send')).hookSpecificOutput.permissionDecision)
  })()
  const receipt = run(query, { abortController: controller, timeoutMs: 10 })
  if (reason === 'run-end') setTimeout(() => controller.abort(reason), 5)
  expect((await receipt).outcome).toBe(`not-delivered:${reason === 'timeout' ? 'timeout' : 'aborted'}`)
  expect(decisions, 'the live consumer must be fenced before receipt deactivation').toEqual(['deny'])
})

it('labels requests after a stuck drain distinctly from run-end aborts', async () => {
  vi.useFakeTimers()
  try {
    let calls = 0
    const query = () => { calls += 1; return { [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }) } }
    const manager = createParentWakeManager({ parentSession: parent, parentMode: 'bypass', query, accountGate, env: {}, log: () => {}, wakeOptions: { timeoutMs: 5 } })
    manager.start(request)
    manager.start({ ...request, requestId: `dodreq-${'b'.repeat(24)}` })
    await vi.advanceTimersByTimeAsync(5_005)
    expect(manager.receipts.map((receipt: { outcome: string }) => receipt.outcome)).toEqual(['not-delivered:timeout', 'not-delivered:prior-waker-stuck'])
    await manager.finish()
    manager.start({ ...request, requestId: `dodreq-${'c'.repeat(24)}` })
    await manager.finish()
    expect(manager.receipts[2].outcome).toBe('not-delivered:aborted')
    expect(calls).toBe(1)
  } finally { vi.useRealTimers() }
})

it('keeps normal run-end abort labels when finish precedes drain expiry', async () => {
  vi.useFakeTimers()
  try {
    const query = () => ({ [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }) })
    const manager = createParentWakeManager({ parentSession: parent, parentMode: 'bypass', query, accountGate, env: {}, log: () => {}, wakeOptions: { timeoutMs: 100 } })
    manager.start(request)
    manager.start({ ...request, requestId: `dodreq-${'b'.repeat(24)}` })
    await vi.advanceTimersByTimeAsync(0)
    const finished = manager.finish()
    await vi.advanceTimersByTimeAsync(5_000)
    await finished
    expect(manager.receipts.map((receipt: { outcome: string }) => receipt.outcome)).toEqual(['not-delivered:aborted', 'not-delivered:aborted'])
  } finally { vi.useRealTimers() }
})

it('documents the parent log watcher alongside the fast wake path', () => {
  const text = readFileSync(new URL('../../../../plugin/skills/sdk-pilot/SKILL.md', import.meta.url), 'utf8')
  const watch = text.split('## Watch')[1]!.replace(/\s+/gu, ' ')
  expect(watch).not.toContain('no log watcher needs to be armed')
  expect(watch).toMatch(/watch[^.]*log[^.]*`decision request:`/u)
  expect(watch).toContain('not-delivered:held')
  expect(watch).toContain('unconfirmed:recipient-notice')
})

describe('wake retry before delivery', () => {
  const sequence = (runs: unknown[][]) => { let i = 0; return vi.fn((args: { options: WakeOptions }) => queryFor(runs[Math.min(i++, runs.length - 1)]!)(args)) }
  const managerFor = (query: unknown, extra = {}) => createParentWakeManager({ parentSession: parent, parentMode: 'bypass', query, accountGate, env: {}, log: () => {}, ...extra })
  const outcomes = (manager: { receipts: Array<{ outcome: string }> }) => manager.receipts.map((receipt) => receipt.outcome)
  it('starts a fresh waker after the fence refuses a relabelled body, and records both attempts', async () => {
    const query = sequence([[assistant([send({ message: 'wake-up', summary: 'wake-up' })])], [assistant([send()]), result('{"success":true}')]])
    const logs: string[] = []
    const manager = managerFor(query, { log: (line: string) => logs.push(line) })
    manager.start(request)
    await vi.waitFor(() => expect(manager.receipts).toHaveLength(2))
    await manager.finish()
    expect(outcomes(manager)).toEqual(['not-delivered:denied', 'transport-accepted'])
    expect(manager.receipts.map((receipt: { attempt: number }) => receipt.attempt)).toEqual([1, 2])
    expect(query).toHaveBeenCalledTimes(2)
    expect(logs).toEqual([`parent wake: not-delivered:denied request=${request.requestId} tool_use=none denied=SendMessage`, `parent wake: transport-accepted request=${request.requestId} tool_use=send-1 attempt=2`])
  })
  it('stops after three attempts that never call SendMessage', async () => {
    const query = sequence([[assistant([])]])
    const manager = managerFor(query)
    manager.start(request)
    await vi.waitFor(() => expect(manager.receipts).toHaveLength(3))
    await manager.finish()
    expect(outcomes(manager)).toEqual(['not-delivered:no-call', 'not-delivered:no-call', 'not-delivered:no-call'])
    expect(query).toHaveBeenCalledTimes(3)
    expect(manager.receipts.map((receipt: { attempt: number }) => receipt.attempt)).toEqual([1, 2, 3])
  })
  it.each([
    ['transport-refused', [assistant([send()]), result('{"success":false}')]],
    ['stream-ended', [assistant([send()])]],
    ['denied', [assistant([send(), send({ message: 'short label' }, 'second-send')])]],
  ])('never retries once a send was admitted (%s)', async (outcome, messages) => {
    const query = sequence([messages as unknown[]])
    const manager = managerFor(query)
    manager.start(request)
    await vi.waitFor(() => expect(manager.receipts).toHaveLength(1))
    await manager.finish()
    expect(outcomes(manager)).toEqual([`${outcome === 'transport-refused' ? 'not-delivered' : 'unconfirmed'}:${outcome}`])
    expect(query).toHaveBeenCalledTimes(1)
  })
})

describe('wake retry deadline', () => {
  it('rechecks the deadline before a retry', async () => {
    let now = 100
    const query = vi.fn((args: { options: WakeOptions }) => { now = 200; return queryFor([assistant([])])(args) })
    const manager = createParentWakeManager({ parentSession: parent, parentMode: 'bypass', query, accountGate, env: {}, log: () => {}, now: () => now })
    manager.start({ ...request, deadline: 150 })
    await vi.waitFor(() => expect(manager.receipts).toHaveLength(2))
    await manager.finish()
    expect(manager.receipts.map((receipt: { outcome: string }) => receipt.outcome)).toEqual(['not-delivered:no-call', 'not-sent:expired'])
    expect(query).toHaveBeenCalledTimes(1)
  })
})

it('gives the waker the exact body between markers, never a label or the user turn', () => {
  const options = buildWakeOptions({ parentSession: parent, parentMode: 'bypass', body: body(), env: {}, abortController: new AbortController() })
  expect(options.systemPrompt).toContain('never a short label')
  expect(options.systemPrompt.endsWith(`\n<body>\n${body()}\n</body>`)).toBe(true)
  // The harness prepends an environment reminder to the user turn; "copy the user turn" made the model send it.
  expect(options.systemPrompt).not.toContain('user turn')
  expect(options.systemPrompt).not.toContain('wake-up')
})

it('rechecks run-end closure before a retry', async () => {
  const query = vi.fn(queryFor([assistant([])]))
  let finished: Promise<void> | undefined
  const manager = createParentWakeManager({ parentSession: parent, parentMode: 'bypass', query, accountGate, env: {}, log: () => { finished ??= manager.finish() } })
  manager.start(request)
  await vi.waitFor(() => expect(manager.receipts).toHaveLength(2))
  await finished
  expect(query).toHaveBeenCalledTimes(1)
  expect(manager.receipts).toMatchObject([{ outcome: 'not-delivered:no-call', attempt: 1 }, { outcome: 'not-delivered:aborted', attempt: 2 }])
})

it.each([
  ['transport-accepted', [assistant([send()]), result('{"success":true}')]],
  ['not-delivered:held', [assistant([send()]), informational()]],
  ['unconfirmed:recipient-notice', [assistant([send()]), informational('Cross-session message refused by recipient')]],
])('never retries the terminal outcome %s', async (outcome, messages) => {
  const query = vi.fn(queryFor(messages as unknown[]))
  const manager = createParentWakeManager({ parentSession: parent, parentMode: 'bypass', query, accountGate, env: {}, log: () => {} })
  manager.start(request)
  await vi.waitFor(() => expect(manager.receipts).toHaveLength(1))
  await manager.finish()
  expect(query).toHaveBeenCalledTimes(1)
  expect(manager.receipts).toMatchObject([{ outcome, attempt: 1 }])
})

it('never retries an account refusal even without an admitted send', async () => {
  const query = vi.fn((args: { options: WakeOptions }) => Object.assign(queryFor([assistant([])])(args), { accountInfo: async () => ({ email: 'wrong@example.invalid', apiProvider: 'firstParty' }) }))
  const gate = () => createAccountGate({ expectAccount: 'right@example.invalid', launchEnv: {}, profileEnv: {}, log: () => {} })
  const manager = createParentWakeManager({ parentSession: parent, parentMode: 'bypass', query, accountGate: gate, env: {}, log: () => {} })
  manager.start(request)
  await vi.waitFor(() => expect(manager.receipts).toHaveLength(1))
  await manager.finish()
  expect(query).toHaveBeenCalledTimes(1)
  expect(manager.receipts).toMatchObject([{ outcome: 'not-delivered:account', tool_use_id: null, attempt: 1 }])
})

it.each([0, 5_000])('does not launch a deferred account callback after finish with %i ms of drain', async (drainMs) => {
  vi.useFakeTimers()
  try {
    const account = deferredAccount()
    const query = vi.fn(queryFor([assistant([])]))
    const manager = createParentWakeManager({ parentSession: parent, parentMode: 'bypass', query, accountGate: () => account.gate, env: {}, log: () => {} })
    manager.start(request)
    await account.ready
    const finished = manager.finish()
    await vi.advanceTimersByTimeAsync(drainMs)
    account.release()
    await finished
    await vi.advanceTimersByTimeAsync(0)
    expect(query).not.toHaveBeenCalled()
    expect(manager.receipts).toMatchObject([{ outcome: 'not-delivered:aborted', tool_use_id: null }])
  } finally { vi.useRealTimers() }
})

it.each([150, 151, NaN])('does not launch a deferred account callback when the clock reaches %s', async (expiredNow) => {
  let now = 149
  const account = deferredAccount()
  const query = vi.fn(queryFor([assistant([])]))
  const receipt = run(query, { accountGate: () => account.gate, deadline: 150, now: () => now })
  await account.ready
  now = expiredNow
  account.release()
  expect(await receipt).toMatchObject({ outcome: 'not-sent:expired', tool_use_id: null })
  expect(query).not.toHaveBeenCalled()
})

it.each([
  ['bypass', 149, 'allow'], ['bypass', 150, 'deny'], ['bypass', 151, 'deny'],
  ['prompting', 149, 'allow'], ['prompting', 150, 'deny'], ['prompting', 151, 'deny'],
])('checks the send deadline in %s mode at clock %i (%s)', async (parentMode, sendTime, decision) => {
  let now = 149
  const decisions: string[] = []
  const query = ({ options }: WakeQuery) => (async function* () {
    now = sendTime as number
    decisions.push((await options.hooks.PreToolUse[0]!.hooks[0]!(hookInput(input()), 'send-1')).hookSpecificOutput.permissionDecision)
    yield result('{"success":true}')
  })()
  const receipt = await run(query, { parentMode, deadline: 150, now: () => now })
  expect(decisions).toEqual([decision])
  expect(receipt.tool_use_id).toBe(decision === 'allow' ? 'send-1' : null)
  expect(receipt.outcome === 'transport-accepted').toBe(decision === 'allow')
})

it.each([
  ['timeout', heldContent, 'held'], ['run-end', heldContent, 'held'],
  ['timeout', 'Cross-session message refused by recipient', 'recipient-notice'],
  ['run-end', 'Cross-session message refused by recipient', 'recipient-notice'],
])('records a recipient notice during the drain after %s: %s', async (reason, content, outcome) => {
  vi.useFakeTimers()
  try {
    const controller = new AbortController(); const draining = deferred()
    const query = ({ options }: WakeQuery) => (async function* () {
      yield* queryFor([assistant([send()])])({ options })
      await draining.promise
      yield informational(content)
    })()
    let settled = false
    const receipt = run(query, { abortController: controller, timeoutMs: 5 }).then((value: { outcome: string }) => { settled = true; return value })
    await vi.advanceTimersByTimeAsync(0)
    if (reason === 'run-end') controller.abort(reason)
    await vi.advanceTimersByTimeAsync(5)
    expect(settled, 'the receipt must wait for the drain').toBe(false)
    draining.resolve()
    expect((await receipt).outcome).toBe(outcome === 'held' ? 'not-delivered:held' : 'unconfirmed:recipient-notice')
  } finally { vi.useRealTimers() }
})

it.each(['timeout', 'run-end'])('does not promote a successful correlated result during the drain after %s', async (reason) => {
  vi.useFakeTimers()
  try {
    const controller = new AbortController(); const draining = deferred()
    const query = ({ options }: WakeQuery) => (async function* () {
      yield* queryFor([assistant([send()])])({ options })
      await draining.promise
      yield result('{"success":true}')
    })()
    const receipt = run(query, { abortController: controller, timeoutMs: 5 })
    await vi.advanceTimersByTimeAsync(0)
    if (reason === 'run-end') controller.abort(reason)
    await vi.advanceTimersByTimeAsync(5)
    draining.resolve()
    expect((await receipt).outcome).toBe(`unconfirmed:${reason === 'timeout' ? 'timeout' : 'aborted'}`)
  } finally { vi.useRealTimers() }
})

const uncorrelatedQuery = (reason: string, admitted = true) => ({ options }: WakeQuery) => (async function* () {
  if (admitted) yield* queryFor([assistant([send()])])({ options })
  if (reason === 'denied') yield* queryFor([assistant([send({ to: 'other' }, 'denied-send')])])({ options })
  if (reason === 'stream-ended') yield result('{"success":true}', 'unrelated-send')
  if (reason === 'error') throw new Error('stream failed after possible delivery')
  if (reason === 'aborted') options.abortController.abort('run-end')
  if (reason === 'timeout') await new Promise<void>((done) => options.abortController.signal.addEventListener('abort', () => done(), { once: true }))
})()

it.each(['timeout', 'stream-ended', 'aborted', 'error', 'denied'].flatMap((reason) => [true, false].map((admitted) => ({ reason, admitted }))))('classifies an uncorrelated $reason with admitted=$admitted from send evidence', async ({ reason, admitted }) => {
  vi.useFakeTimers()
  try {
    const logs: string[] = []
    const receipt = run(uncorrelatedQuery(reason, admitted), { timeoutMs: 5, log: (line: string) => logs.push(line) })
    await vi.advanceTimersByTimeAsync(5)
    const outcome = `${admitted ? 'unconfirmed' : 'not-delivered'}:${!admitted && reason === 'stream-ended' ? 'no-call' : reason}`
    expect(await receipt).toMatchObject({ outcome, tool_use_id: admitted ? 'send-1' : null })
    expect(logs).toEqual([`parent wake: ${outcome} request=${request.requestId} tool_use=${admitted ? 'send-1' : 'none'}${reason === 'denied' ? ' denied=SendMessage' : ''}`])
  } finally { vi.useRealTimers() }
})

it.each(['timeout', 'stream-ended', 'aborted', 'error', 'denied'])('never retries an unconfirmed:%s receipt with an admitted send', async (reason) => {
  vi.useFakeTimers()
  try {
    const query = vi.fn(uncorrelatedQuery(reason))
    const manager = createParentWakeManager({ parentSession: parent, parentMode: 'bypass', query, accountGate, env: {}, log: () => {}, wakeOptions: { timeoutMs: 5 } })
    manager.start(request)
    await vi.advanceTimersByTimeAsync(5)
    await manager.finish()
    expect(manager.receipts).toMatchObject([{ outcome: `unconfirmed:${reason}`, tool_use_id: 'send-1', attempt: 1 }])
    expect(manager.receipts).toHaveLength(1)
    expect(query).toHaveBeenCalledTimes(1)
  } finally { vi.useRealTimers() }
})

it('keeps an admitted send unconfirmed when account error classification itself throws', async () => {
  const gate = () => ({ ...accountGate(), errorToRethrow: () => { throw new Error('classification failed') } })
  expect(await run(uncorrelatedQuery('error'), { accountGate: gate })).toMatchObject({ outcome: 'unconfirmed:error', tool_use_id: 'send-1' })
})

it.each(['Cross-session message delivered', 'Cross-session message queued', 'Cross-session message'].flatMap((content) => ['before-result', 'after-result', 'without-result'].map((order) => ({ content, order }))))('keeps a non-hold recipient notice unconfirmed ($order): $content', async ({ content, order }) => {
  const messages = [assistant([send()])]
  const notice = informational(content)
  const correlated = result('{"success":true}')
  const tail = order === 'before-result' ? [notice, correlated] : [correlated, notice]
  const receipt = await run(queryFor([...messages, ...(order === 'without-result' ? [notice] : tail)]))
  expect(receipt).toMatchObject({ outcome: 'unconfirmed:recipient-notice', tool_use_id: 'send-1' })
})
