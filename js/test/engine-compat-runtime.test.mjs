// Real-runtime checks for @dsh-android/engine-compat and plugin-guard's default (non-injected) fork
// path, against installed dsh module trees — no engine process, no profile, no native bindings:
//   node --test js/test/engine-compat-runtime.test.mjs
//
// Optional module trees (each one is exercised when present; the test is skipped otherwise):
//   DSH_STAGE_NM        a built engine stage's node_modules (default: toolchains/out/engine-build/stage/node_modules)
//   DSH_COMPAT_030_NM   a dsh 0.3.0-rc.2 node_modules tree (e.g. /tmp/dsh-compare/030/node_modules)
//   DSH_COMPAT_022_NM   a dsh 0.2.2-rc.5 node_modules tree (e.g. /tmp/dsh-compare/022/node_modules)
// The adapter is copied into a temp node_modules/@dsh-android/engine-compat with @deepseek-ai symlinked
// to the tree, so its real dynamic imports resolve exactly as they do in the built engine. The tree
// itself is never modified.
import test from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const JS_DIR = resolve(fileURLToPath(new URL('..', import.meta.url)))
const AGENT_DIR = resolve(JS_DIR, '..')
const COMPAT_DIR = join(JS_DIR, 'packages/engine-compat')
const GUARD_FILES = ['session-fork.js', 'observations.js', 'continuation.js']

const STAGE = resolve(process.env.DSH_STAGE_NM ?? join(AGENT_DIR, 'toolchains/out/engine-build/stage/node_modules'))

function describeRoot(label, nm, expected) {
  if (nm === undefined || nm === '') return undefined
  const dir = resolve(nm)
  if (!existsSync(join(dir, '@deepseek-ai/dsh-session/package.json'))) return undefined
  const engine = existsSync(join(dir, '@deepseek-ai/dsh-session-store/package.json')) ? '0.3' : '0.2'
  if (expected !== undefined && engine !== expected) throw new Error(`${label} at ${dir} is a dsh ${engine} layout, expected ${expected}`)
  return { label, nm: dir, engine }
}

const roots = []
for (const candidate of [
  describeRoot('stage', STAGE),
  describeRoot('0.3.0 tree', process.env.DSH_COMPAT_030_NM, '0.3'),
  describeRoot('0.2.2 tree', process.env.DSH_COMPAT_022_NM, '0.2'),
]) {
  if (candidate !== undefined && !roots.some(root => root.nm === candidate.nm)) roots.push(candidate)
}

/**
 * A realistic log in the shape dsh 0.3.0 validates (surface markers, model-sourced assistant message)
 * that 0.2.2 validates too: a closed first turn (with a guard plugin record in its log) and a second
 * turn whose first step closed and second step is open at the steered message m3.
 */
function sourceLog() {
  const message = (id, role, text) => role === 'user'
    ? { id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } }
    : { id, role: 'assistant', content: [{ type: 'text', text }], source: { kind: 'model', provider: 'p', model: 'm' } }
  const raw = [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'step/start', data: { turn: 1, step: 1 } },
    { type: 'user/message', surfaceOp: 'append', data: message('m1', 'user', 'hi') },
    { type: 'plugin:android-guard/fs-observed', ignorable: true, data: { key: '/home/a.txt', path: '/home/a.txt', version: 'v1' } },
    { type: 'assistant/message', surfaceOp: 'append', data: { turn: 1, step: 1, stream: [], message: message('a1', 'assistant', 'hello') } },
    { type: 'step/end', data: { turn: 1, step: 1 } },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'turn/start', data: { turn: 2 } },
    { type: 'step/start', data: { turn: 2, step: 1 } },
    { type: 'user/message', surfaceOp: 'append', data: message('m2', 'user', 'open the app') },
    { type: 'assistant/message', surfaceOp: 'append', data: { turn: 2, step: 1, stream: [], message: message('a2', 'assistant', 'opening') } },
    { type: 'step/end', data: { turn: 2, step: 1 } },
    { type: 'step/start', data: { turn: 2, step: 2 } },
    { type: 'user/message', surfaceOp: 'append', data: message('m3', 'user', 'and then the other one') },
    { type: 'assistant/message', surfaceOp: 'append', data: { turn: 2, step: 2, stream: [], message: message('a3', 'assistant', 'done') } },
    { type: 'step/end', data: { turn: 2, step: 2 } },
    { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } },
  ]
  return raw.map((event, seq) => ({ ...event, seq, time: 1000 + seq }))
}

/** Put the real engine-compat (and session-fork) into a temp node_modules next to the tree's @deepseek-ai. */
function stageAdapter(t, nm) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-engine-compat-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const compatDir = join(root, 'node_modules/@dsh-android/engine-compat')
  mkdirSync(compatDir, { recursive: true })
  const manifest = JSON.parse(readFileSync(join(COMPAT_DIR, 'package.json'), 'utf8'))
  for (const file of manifest.files) {
    mkdirSync(dirname(join(compatDir, file)), { recursive: true })
    cpSync(join(COMPAT_DIR, file), join(compatDir, file))
  }
  const guardDir = join(root, 'node_modules/@dsh-android/plugin-guard')
  mkdirSync(guardDir, { recursive: true })
  for (const file of GUARD_FILES) cpSync(join(JS_DIR, 'packages/plugin-guard', file), join(guardDir, file))
  symlinkSync(join(nm, '@deepseek-ai'), join(root, 'node_modules/@deepseek-ai'), 'dir')
  return {
    root,
    compatUrl: pathToFileURL(join(compatDir, 'index.js')).href,
    sessionForkUrl: pathToFileURL(join(guardDir, 'session-fork.js')).href,
    observationsUrl: pathToFileURL(join(guardDir, 'observations.js')).href,
    continuationUrl: pathToFileURL(join(guardDir, 'continuation.js')).href,
  }
}

/** Resolve once [predicate] holds (async engine writes settle over a few ticks). */
async function waitFor(predicate, attempts = 100) {
  for (let i = 0; i < attempts; i++) {
    if (predicate()) return true
    await new Promise(resolve => setImmediate(resolve))
  }
  return predicate()
}

/** A live/detached session of the installed engine, usable by the engine's own appendPluginRecord. */
async function liveSession(runtime, nm) {
  if (runtime.engine === '0.3') {
    const [sessionDefs, sessionData] = await Promise.all([
      import(pathToFileURL(join(nm, '@deepseek-ai/dsh-session/lib/index.js')).href),
      import(pathToFileURL(join(nm, '@deepseek-ai/dsh-session-data/lib/index.js')).href),
    ])
    const header = sessionDefs.buildSessionHeader('live-src', { cwd: '/data/home' })
    const checked = sessionDefs.checkSessionLog('live-src', header, undefined, undefined, 'snapshot')
    const data = new sessionData.ArraySessionData(checked, {
      getState() { throw new Error('session states are not read by this check') },
      getStates() { return new Map() },
    })
    return runtime.Session.fromData(data, { mode: 'create', projections: [] })
  }
  return runtime.Session.create('live-src', undefined, { version: 4, id: 'live-src', createdAt: 1, cwd: '/data/home', isSeeded: false }, 0, [])
}

/** A fake `ctx` with a stored source session and a recording persistence, for plugin-guard's fork. */
function forkHarness(events) {
  const header = { version: 4, id: 'src', createdAt: 1, cwd: '/data/home', isSeeded: false }
  const stored = new Map([['src', { header, events, inherited: 0 }]])
  const handlers = []
  const ctx = {
    on(event, fn) { if (event === 'sdk-extensions/resolve') handlers.push(fn); return () => {} },
    get(name) {
      if (name !== 'sessionPersistence') return undefined // no live session, no message projections
      return {
        async stat(id) { return stored.has(id) ? { header: stored.get(id).header } : undefined },
        async open(id, access) {
          assert.equal(access, 'read')
          const source = stored.get(id)
          return { header: source.header, async read() { return { events: source.events } }, async close() {} }
        },
        async create(childHeader, options) {
          const child = { header: childHeader, events: [], inherited: options?.inheritedEventCount ?? 0, durable: false, closed: false }
          stored.set(childHeader.id, child)
          return {
            async append(batch) {
              assert.equal(batch[0]?.seq, child.events.length, 'the seed batch must continue the stored log')
              child.events.push(...batch)
            },
            async flush() { child.durable = true },
            async close() { child.closed = true },
          }
        },
      }
    },
  }
  return { ctx, stored, handlers }
}

for (const root of roots) {
  test(`${root.label} (${root.engine}): engine-compat loads the real runtime and validates/records through it`, async t => {
    const staged = stageAdapter(t, root.nm)
    const compat = await import(staged.compatUrl)
    const runtime = await compat.loadSessionRuntime()
    assert.equal(runtime.engine, root.engine)
    for (const name of ['buildForkSeed', 'Session', 'SessionStore', 'appendPluginRecord', 'validateForkSeed']) {
      assert.equal(typeof runtime[name], 'function', `${name} is provided`)
    }
    assert.ok(Object.isFrozen(runtime))
    assert.equal(await compat.loadSessionRuntime(), runtime, 'the runtime is cached')

    // The real helpers the guard plugins load through the adapter still exist in this engine.
    assert.equal(typeof (await compat.loadModelSelectionInstaller()), 'function')
    const tools = await compat.loadSessionTitleTools()
    assert.equal(typeof tools.executeSessionTitleLlm, 'function')
    assert.equal(typeof tools.normalizeSessionTitle, 'function')

    // Fork seeds: the whole log, a prefix ending at a completed turn, and a cut inside an open turn.
    const events = sourceLog()
    const childHeader = { version: 4, id: 'child', createdAt: 2, cwd: '/data/home', isSeeded: true }
    const full = runtime.buildForkSeed(events, events.length - 1)
    assert.equal(full.length, events.length + 1)
    assert.equal(full.at(-1).type, 'session/end-seed')
    assert.equal(full.at(-1).data.inherited, true)
    assert.equal(await compat.validateForkSeed('child', full, childHeader, events.length, []), undefined)

    const wholeTurns = runtime.buildForkSeed(events, 6)
    assert.deepEqual(wholeTurns.map(e => e.type), ['turn/start', 'step/start', 'user/message', 'plugin:android-guard/fs-observed', 'assistant/message', 'step/end', 'turn/end', 'session/end-seed'])
    assert.doesNotThrow(() => runtime.validateForkSeed('child', wholeTurns, childHeader, 7, []))

    // m3 is steered into the open second step: the prefix includes its step/start, and the seed closes
    // the open step and turn with forked closers.
    const openTurn = runtime.buildForkSeed(events, 12)
    assert.equal(openTurn[13].type, 'session/end-seed')
    assert.equal(openTurn[13].data.inherited, true)
    assert.deepEqual(openTurn.slice(-2).map(e => e.type), ['step/end', 'turn/end'])
    assert.equal(openTurn.at(-1).type, 'turn/end')
    assert.equal(openTurn.at(-1).data.reason.kind, 'forked')
    assert.doesNotThrow(() => runtime.validateForkSeed('child', openTurn, childHeader, 13, []))

    // The engine's own validation is used, not bypassed: a broken seed or header is refused.
    const badSeq = full.map((event, index) => index === 2 ? { ...event, seq: 5 } : event)
    assert.throws(() => runtime.validateForkSeed('child', badSeq, childHeader, events.length, []), /seed event at index 2 has seq 5 \(expected 2\)/)
    const noSurface = full.map((event, index) => {
      if (index !== 2) return event
      const { surfaceOp, ...rest } = event
      return rest
    })
    assert.throws(() => runtime.validateForkSeed('child', noSurface, childHeader, events.length, []), /surface-eligible and requires a surfaceOp marker/)
    assert.throws(() => runtime.validateForkSeed('child', full, { ...childHeader, version: 99 }, events.length, []), /session header version must be 4, got 99/)
    assert.throws(() => runtime.validateForkSeed('other', full, childHeader, events.length, []), /session header id "child" does not match session id "other"/)
    await assert.rejects(compat.validateForkSeed('child', badSeq, childHeader, events.length, []), /seed event at index 2 has seq 5/)

    // appendPluginRecord writes through the real engine writer of this layout, and failures are explicit.
    const session = await liveSession(runtime, root.nm)
    const before = session.seq
    const data = { key: '/home/a.txt', path: '/home/a.txt', version: 'v1' }
    assert.equal(await compat.appendPluginRecord(session, 'plugin:android-guard/fs-observed', data), before)
    assert.equal(await compat.appendPluginRecord(session, 'plugin:android-guard/turn-outcome', { turn: 1, reason: 'done', todos: null, nudges: 0 }), before + 1)
    assert.equal(session.seq, before + 2)
    const record = session.snapshotEvents().find(event => event.seq === before)
    assert.equal(record.type, 'plugin:android-guard/fs-observed')
    assert.equal(record.ignorable, true)
    assert.deepEqual(record.data, data)
    const outcome = session.snapshotEvents().find(event => event.seq === before + 1)
    assert.equal(outcome.type, 'plugin:android-guard/turn-outcome')
    assert.equal(outcome.ignorable, true)
    await assert.rejects(
      compat.appendPluginRecord(session, 'not-a-plugin-record', { a: 1 }),
      error => error instanceof compat.EngineCompatError && error.code === compat.ERROR_CODES.APPEND_FAILED && error.cause instanceof Error && /plugin record type/.test(error.cause.message),
    )
    assert.equal(session.seq, before + 2, 'a refused record leaves the log unchanged')

    // plugin-guard's own observers on their default path: the `fs/observed` record and the
    // `turn/end` outcome record land in a real session of this engine through engine-compat.
    const observedSession = await liveSession(runtime, root.nm)
    const observations = await import(staged.observationsUrl)
    const observationWarnings = []
    const observationBus = {
      handler: undefined,
      on(name, fn) { if (name === 'fs/observed') this.handler = fn; return () => {} },
      emit(name, ...args) { return this.handler?.(...args) },
    }
    observations.setupObservations(observationBus, { fs: () => undefined, log: (level, text) => observationWarnings.push({ level, text }) })
    observationBus.emit('fs/observed', { targetKey: '/home/a.txt', displayPath: '/home/a.txt' }, { kind: 'present', version: 'v1' }, { agent: { session: observedSession } })
    assert.ok(await waitFor(() => observedSession.snapshotEvents().some(event => event.type === observations.OBSERVED_TYPE)), 'the observation record is written through the default append path')
    const recorded = observedSession.snapshotEvents().find(event => event.type === observations.OBSERVED_TYPE)
    assert.equal(recorded.ignorable, true)
    assert.deepEqual(recorded.data, { key: '/home/a.txt', path: '/home/a.txt', version: 'v1' })
    assert.deepEqual(observationWarnings, [])

    const outcomeSession = await liveSession(runtime, root.nm)
    const continuation = await import(staged.continuationUrl)
    const outcomeWarnings = []
    const turnHandlers = new Map()
    const turnCtx = { on(name, fn) { turnHandlers.set(name, fn); return () => {} } }
    continuation.setupContinuation(turnCtx, { log: (_ctx, level, text) => outcomeWarnings.push({ level, text }) })
    const stopping = turnHandlers.get('agent/turn-stopping')
    assert.equal(typeof stopping, 'function')
    await stopping({ agent: { session: outcomeSession, inject() { throw new Error('a done turn is not continued') } }, turn: 1, signal: new AbortController().signal })
    assert.ok(await waitFor(() => outcomeSession.snapshotEvents().some(event => event.type === continuation.OUTCOME_TYPE)), 'the turn-outcome record is written through the default append path')
    const turnOutcome = outcomeSession.snapshotEvents().find(event => event.type === continuation.OUTCOME_TYPE)
    assert.equal(turnOutcome.ignorable, true)
    assert.deepEqual(turnOutcome.data, { turn: 1, reason: 'done', todos: null, nudges: 0 })
    assert.deepEqual(outcomeWarnings, [])

    // plugin-guard's fork on its default path (no injected buildForkSeed/validate): engine-compat picks the runtime.
    const { METHOD, setupSessionFork } = await import(staged.sessionForkUrl)
    const harness = forkHarness(sourceLog())
    setupSessionFork(harness.ctx)
    const fork = harness.handlers.map(handler => handler(METHOD)).find(Boolean)

    // 编辑/重试 before m2: the child keeps the closed first turn and its plugin record, no closers.
    const edited = await fork({ sessionId: 'src', childSessionId: 'child-edit', beforeMessageId: 'm2' })
    assert.deepEqual(edited, { sessionId: 'child-edit', inherited: 7, closers: [] })
    const child = harness.stored.get('child-edit')
    assert.equal(child.header.isSeeded, true)
    assert.equal(child.header.id, 'child-edit')
    assert.equal(child.header.cwd, '/data/home')
    assert.equal(child.inherited, 7)
    assert.equal(child.events.length, 8)
    assert.deepEqual(child.events.slice(-2).map(e => e.type), ['turn/end', 'session/end-seed'])
    assert.ok(child.durable && child.closed)
    assert.equal(harness.stored.get('src').events.length, 17, 'the source is untouched')

    // A cut inside an open turn: validated seed with the engine's forked closers handed to the app.
    const steered = await fork({ sessionId: 'src', childSessionId: 'child-steer', beforeMessageId: 'm3' })
    assert.equal(steered.inherited, 13)
    assert.deepEqual(steered.closers.map(e => e.type), ['step/end', 'turn/end'])
    assert.equal(steered.closers.at(-1).data.reason.kind, 'forked')
    const steeredChild = harness.stored.get('child-steer')
    assert.equal(steeredChild.events.length, 16)
    assert.ok(steeredChild.durable && steeredChild.closed)

    // 从这里分叉: the whole log, written and validated through the same default path.
    const whole = await fork({ sessionId: 'src', childSessionId: 'child-all' })
    assert.deepEqual(whole, { sessionId: 'child-all', inherited: 17, closers: [] })
    assert.equal(harness.stored.get('child-all').events.length, 18)
    assert.ok(harness.stored.get('child-all').durable)

    // An invalid header still fails before anything is stored.
    await assert.rejects(fork({ sessionId: 'src', childSessionId: 'child-missing', beforeMessageId: 'nope' }), /is not in session "src"/)
    assert.equal(harness.stored.has('child-missing'), false)
  })
}

if (roots.length === 0) {
  test('real-runtime checks (skipped: no dsh module tree found)', { skip: 'set DSH_STAGE_NM or DSH_COMPAT_030_NM to a dsh node_modules tree' }, () => {})
}
