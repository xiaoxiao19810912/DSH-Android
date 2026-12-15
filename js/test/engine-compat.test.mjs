// @dsh-android/engine-compat: the single version adapter between the guard plugins and dsh's session
// runtime. Pure unit tests with an injected module loader (no dsh tree needed):
//   node --test js/test/engine-compat.test.mjs
// Real 0.3.0/0.2.2 modules (including the plugin-guard session-fork default path) are exercised in
// engine-compat-runtime.test.mjs when an engine node_modules tree is passed.
import test from 'node:test'
import assert from 'node:assert/strict'
import { ERROR_CODES, EngineCompatError, createEngineCompat } from '../packages/engine-compat/index.js'

const SESSION = '@deepseek-ai/dsh-session'
const STORE = '@deepseek-ai/dsh-session-store'
const AGENT = '@deepseek-ai/dsh-agent'
const TITLE = '@deepseek-ai/dsh-session-title'
const TITLE_LLM = '@deepseek-ai/dsh-session-title-llm'

const missing = specifier => Object.assign(
  new Error(`Cannot find package '${specifier}' imported from /engine/node_modules/@dsh-android/engine-compat/index.js`),
  { code: 'ERR_MODULE_NOT_FOUND' },
)

/** A loader over a specifier → module table; an absent entry fails like Node's missing package. */
function loader(modules, imports = []) {
  return async specifier => {
    imports.push(specifier)
    const value = modules[specifier]
    if (value === undefined) throw missing(specifier)
    if (value instanceof Error) throw value
    return value
  }
}

/** A 0.3.0 layout: dsh-session has buildForkSeed only; dsh-session-store has Session and the writer. */
function runtime030({ appendError, appendResult = 3 } = {}) {
  const appends = []
  const validations = []
  const legacyAppends = []
  class Session {
    static fromData() { throw new Error('not constructed in this test') }
    static create() { throw new Error('0.3.0 has no Session.create; the adapter must not call it') }
  }
  class SessionStore {}
  const store = {
    Session,
    SessionStore,
    appendPluginRecord(session, type, data) {
      appends.push({ session, type, data })
      if (appendError !== undefined) throw appendError
      return appendResult
    },
    validateSessionLog(header, events, inherited, eventState, projections) {
      validations.push({ header, events, inherited, eventState, projections })
    },
  }
  const session = {
    buildForkSeed: (events, boundary) => ({ seed: true, events, boundary }),
    // dsh-session 0.3.0 does not export the writer; if the adapter ever fell back to it, this trap runs.
    appendPluginRecord: (...args) => { legacyAppends.push(args); return 99 },
  }
  return { store, session, appends, validations, legacyAppends }
}

/** A 0.2.2 layout: everything in dsh-session's main entry. */
function runtime022({ appendError, appendResult = 5 } = {}) {
  const appends = []
  const created = []
  class Session {
    static create(...args) { created.push(args); return { fake: true } }
  }
  class SessionStore {}
  const session = {
    buildForkSeed: (events, boundary) => ({ legacySeed: true, events, boundary }),
    Session,
    SessionStore,
    appendPluginRecord(sessionArg, type, data) {
      appends.push({ session: sessionArg, type, data })
      if (appendError !== undefined) throw appendError
      return appendResult
    },
  }
  return { session, appends, created }
}

test('0.3.0: Session and appendPluginRecord come from dsh-session-store, buildForkSeed from dsh-session', async () => {
  const fake = runtime030()
  const imports = []
  const compat = createEngineCompat({ importModule: loader({ [STORE]: fake.store, [SESSION]: fake.session }, imports) })
  const runtime = await compat.loadSessionRuntime()
  assert.equal(runtime.engine, '0.3')
  assert.equal(runtime.buildForkSeed, fake.session.buildForkSeed)
  assert.equal(runtime.Session, fake.store.Session)
  assert.equal(runtime.SessionStore, fake.store.SessionStore)
  assert.equal(runtime.appendPluginRecord, fake.store.appendPluginRecord)
  assert.equal(typeof runtime.validateForkSeed, 'function')
  assert.deepEqual(imports, [STORE, SESSION], 'the store is probed first; the session package is still needed for buildForkSeed')
  assert.equal(await compat.loadSessionRuntime(), runtime, 'the loaded runtime is cached')
  assert.deepEqual(imports, [STORE, SESSION], 'later calls import nothing again')
  assert.ok(Object.isFrozen(runtime))
})

test('0.2.2 fallback: when dsh-session-store is not installed, everything comes from dsh-session', async () => {
  const fake = runtime022()
  const imports = []
  const compat = createEngineCompat({ importModule: loader({ [SESSION]: fake.session }, imports) })
  const runtime = await compat.loadSessionRuntime()
  assert.equal(runtime.engine, '0.2')
  assert.equal(runtime.buildForkSeed, fake.session.buildForkSeed)
  assert.equal(runtime.Session, fake.session.Session)
  assert.equal(runtime.SessionStore, fake.session.SessionStore)
  assert.equal(runtime.appendPluginRecord, fake.session.appendPluginRecord)
  assert.equal(typeof runtime.validateForkSeed, 'function')
  assert.deepEqual(imports, [STORE, SESSION])
  assert.equal(await compat.loadSessionRuntime(), runtime)
  assert.deepEqual(imports, [STORE, SESSION])
})

test('appendPluginRecord writes through the 0.3.0 store writer and caches the probe across calls', async () => {
  const fake = runtime030({ appendResult: 11 })
  const imports = []
  const compat = createEngineCompat({ importModule: loader({ [STORE]: fake.store, [SESSION]: fake.session }, imports) })
  const session = { id: 's1' }
  const data = { key: '/home/a.txt', path: '/home/a.txt', version: 'v1' }
  assert.equal(await compat.appendPluginRecord(session, 'plugin:android-guard/fs-observed', data), 11)
  assert.equal(await compat.appendPluginRecord(session, 'plugin:android-guard/turn-outcome', { turn: 1 }), 11)
  assert.deepEqual(fake.appends, [
    { session, type: 'plugin:android-guard/fs-observed', data },
    { session, type: 'plugin:android-guard/turn-outcome', data: { turn: 1 } },
  ])
  assert.deepEqual(fake.legacyAppends, [])
  assert.deepEqual(imports, [STORE, SESSION])
})

test('appendPluginRecord uses the 0.2.2 dsh-session writer when that is the installed layout', async () => {
  const fake = runtime022({ appendResult: 4 })
  const imports = []
  const compat = createEngineCompat({ importModule: loader({ [SESSION]: fake.session }, imports) })
  const session = { id: 's1' }
  assert.equal(await compat.appendPluginRecord(session, 'plugin:android-guard/turn-outcome', { turn: 2 }), 4)
  assert.deepEqual(fake.appends, [{ session, type: 'plugin:android-guard/turn-outcome', data: { turn: 2 } }])
  assert.deepEqual(imports, [STORE, SESSION])
})

test('a refused append rejects explicitly with its cause and never retries the other package', async () => {
  // 0.3.0: a bad record type throws in dsh-session-store; the session package is not a fallback writer.
  const refusal = new Error('plugin record type "not-a-record" must be "plugin:" followed by lowercase slash-separated segments')
  const fake03 = runtime030({ appendError: refusal })
  const compat03 = createEngineCompat({ importModule: loader({ [STORE]: fake03.store, [SESSION]: fake03.session }) })
  await assert.rejects(
    compat03.appendPluginRecord({ id: 's1' }, 'not-a-record', { a: 1 }),
    error => {
      assert.ok(error instanceof EngineCompatError)
      assert.equal(error.code, ERROR_CODES.APPEND_FAILED)
      assert.equal(error.cause, refusal)
      assert.match(error.message, /^appendPluginRecord\("not-a-record"\) failed: plugin record type/)
      return true
    },
  )
  assert.equal(fake03.appends.length, 1)
  assert.deepEqual(fake03.legacyAppends, [], 'the failed 0.3 write is not silently retried elsewhere')

  // 0.2.2: the same explicit rejection; a non-JSON payload is the engine writer's refusal too.
  const legacyRefusal = new Error('plugin record "plugin:x/y" carries non-JSON-serializable data')
  const fake02 = runtime022({ appendError: legacyRefusal })
  const compat02 = createEngineCompat({ importModule: loader({ [SESSION]: fake02.session }) })
  await assert.rejects(
    compat02.appendPluginRecord({ id: 's1' }, 'plugin:x/y', { bad: 1n }),
    error => error instanceof EngineCompatError && error.code === ERROR_CODES.APPEND_FAILED && error.cause === legacyRefusal,
  )
  assert.equal(fake02.appends.length, 1)
})

test('validateForkSeed: 0.3.0 runs the store validateSessionLog with the store projections', async () => {
  const fake = runtime030()
  const compat = createEngineCompat({ importModule: loader({ [STORE]: fake.store, [SESSION]: fake.session }) })
  const seed = [{ type: 'seed' }]
  const header = { version: 4, id: 'child', isSeeded: true }
  const projections = [{ type: 'plugin:projection' }]
  assert.equal(await compat.validateForkSeed('child', seed, header, 3, projections), undefined)
  assert.deepEqual(fake.validations, [{ header, events: seed, inherited: 3, eventState: undefined, projections }])
  // Without store projections the validator gets an empty list, not undefined.
  await compat.validateForkSeed('child', seed, header, 3)
  assert.equal(fake.validations[1].projections.length, 0)
  assert.equal(fake.validations[1].projections instanceof Array, true)
})

test('validateForkSeed: 0.2.2 constructs a detached Session through Session.create(id, seed, header, inherited, projections)', async () => {
  const fake = runtime022()
  const compat = createEngineCompat({ importModule: loader({ [SESSION]: fake.session }) })
  const seed = [{ type: 'seed' }]
  const header = { version: 4, id: 'child', isSeeded: true }
  const projections = [{ type: 'plugin:projection' }]
  await compat.validateForkSeed('child', seed, header, 3, projections)
  await compat.validateForkSeed('child', seed, header, 3)
  assert.deepEqual(fake.created, [
    ['child', seed, header, 3, projections],
    ['child', seed, header, 3, []],
  ])
})

test('fork validation errors propagate from the engine, and a header for another session is refused first', async () => {
  for (const [layout, make] of [
    ['0.3', () => {
      const fake = runtime030()
      const failing = Object.assign(new Error('invalid seed event at index 2: session event "user/message" is surface-eligible and requires a surfaceOp marker'))
      fake.store.validateSessionLog = () => { throw failing }
      return { fake, failing, errorKey: 'validations', modules: { [STORE]: fake.store, [SESSION]: fake.session } }
    }],
    ['0.2', () => {
      const fake = runtime022()
      const failing = Object.assign(new Error('invalid seed event at index 2: session event "user/message" is surface-eligible and requires a surfaceOp marker'))
      fake.session.Session.create = () => { throw failing }
      return { fake, failing, errorKey: 'created', modules: { [SESSION]: fake.session } }
    }],
  ]) {
    const { fake, failing, errorKey, modules } = make()
    const compat = createEngineCompat({ importModule: loader(modules) })
    await assert.rejects(
      compat.validateForkSeed('child', [{ type: 'seed' }], { version: 4, id: 'child', isSeeded: true }, 0, []),
      error => error === failing,
      `${layout}: the engine validation error is not swallowed or rewritten`,
    )
    const seen = fake[errorKey].length
    await assert.rejects(
      compat.validateForkSeed('other', [{ type: 'seed' }], { version: 4, id: 'child', isSeeded: true }, 0, []),
      error => /session header id "child" does not match session id "other"/.test(error.message),
      `${layout}: header.id must be the validated session id`,
    )
    assert.equal(fake[errorKey].length, seen, `${layout}: mismatched headers never reach the engine validator`)
  }
})

test('a broken 0.3.0 install is not silently downgraded to the 0.2.2 layout', async () => {
  const fake = runtime022()
  // The store is installed but one of its own imports is missing: Node reports ERR_MODULE_NOT_FOUND for
  // the *other* package, which must not be mistaken for "session-store is not installed".
  const transitive = Object.assign(
    new Error("Cannot find package '@deepseek-ai/dsh-llm' imported from /engine/node_modules/@deepseek-ai/dsh-session-store/lib/index.js"),
    { code: 'ERR_MODULE_NOT_FOUND' },
  )
  for (const broken of [transitive, new Error('store module evaluation failed')]) {
    const imports = []
    const compat = createEngineCompat({ importModule: loader({ [STORE]: broken, [SESSION]: fake.session }, imports) })
    await assert.rejects(
      compat.loadSessionRuntime(),
      error => error instanceof EngineCompatError && error.code === ERROR_CODES.LOAD_FAILED && error.cause === broken && /cannot load @deepseek-ai\/dsh-session-store/.test(error.message),
    )
    assert.deepEqual(imports, [STORE], 'the legacy session package is not even loaded as a fallback')
  }
})

test('a 0.3.0 store missing a required export is an explicit incompatibility, not a fallback', async () => {
  for (const name of ['Session', 'SessionStore', 'appendPluginRecord', 'validateSessionLog']) {
    const fake = runtime030()
    delete fake.store[name]
    const imports = []
    const compat = createEngineCompat({ importModule: loader({ [STORE]: fake.store, [SESSION]: fake.session }, imports) })
    await assert.rejects(
      compat.loadSessionRuntime(),
      error => error instanceof EngineCompatError && error.code === ERROR_CODES.EXPORT_MISSING
        && error.message.includes('@deepseek-ai/dsh-session-store') && error.message.includes(name),
      `missing ${name}`,
    )
    assert.deepEqual(imports, [STORE, SESSION])
    await assert.rejects(compat.appendPluginRecord({ id: 's1' }, 'plugin:x/y', {}), error => error.code === ERROR_CODES.EXPORT_MISSING)
    assert.deepEqual(fake.legacyAppends, [])
  }
})

test('a 0.2.2 dsh-session missing a required export is an explicit incompatibility', async () => {
  for (const name of ['buildForkSeed', 'Session', 'SessionStore', 'appendPluginRecord']) {
    const fake = runtime022()
    delete fake.session[name]
    const compat = createEngineCompat({ importModule: loader({ [SESSION]: fake.session }) })
    await assert.rejects(
      compat.loadSessionRuntime(),
      error => error instanceof EngineCompatError && error.code === ERROR_CODES.EXPORT_MISSING
        && error.message.includes('@deepseek-ai/dsh-session') && error.message.includes(name),
      `missing ${name}`,
    )
  }
})

test('with neither layout installed the failure names both packages, and a later call retries the probe', async () => {
  const modules = {}
  const imports = []
  const compat = createEngineCompat({ importModule: loader(modules, imports) })
  await assert.rejects(
    compat.loadSessionRuntime(),
    error => error instanceof EngineCompatError && error.code === ERROR_CODES.RUNTIME_UNAVAILABLE
      && /@deepseek-ai\/dsh-session-store is not installed/.test(error.message)
      && /@deepseek-ai\/dsh-session failed to load/.test(error.message)
      && error.cause?.code === 'ERR_MODULE_NOT_FOUND',
  )
  assert.deepEqual(imports, [STORE, SESSION])

  // A failed probe is not cached: once the runtime is present, the next call loads it.
  modules[SESSION] = runtime022().session
  const runtime = await compat.loadSessionRuntime()
  assert.equal(runtime.engine, '0.2')
})

test('loadModelSelectionInstaller returns dsh-agent installModelSelection and caches the import', async () => {
  const install = () => {}
  const imports = []
  const compat = createEngineCompat({ importModule: loader({ [AGENT]: { installModelSelection: install } }, imports) })
  assert.equal(await compat.loadModelSelectionInstaller(), install)
  assert.equal(await compat.loadModelSelectionInstaller(), install)
  assert.deepEqual(imports, [AGENT])

  const noExport = createEngineCompat({ importModule: loader({ [AGENT]: {} }) })
  await assert.rejects(
    noExport.loadModelSelectionInstaller(),
    error => error instanceof EngineCompatError && error.code === ERROR_CODES.EXPORT_MISSING && /@deepseek-ai\/dsh-agent does not export installModelSelection/.test(error.message),
  )
  const absent = createEngineCompat({ importModule: loader({}) })
  await assert.rejects(
    absent.loadModelSelectionInstaller(),
    error => error instanceof EngineCompatError && error.code === ERROR_CODES.LOAD_FAILED && /cannot load @deepseek-ai\/dsh-agent/.test(error.message) && error.cause?.code === 'ERR_MODULE_NOT_FOUND',
  )
})

test('loadSessionTitleTools returns the title executor and normalizer and caches both imports', async () => {
  const execute = async () => {}
  const normalize = () => {}
  const imports = []
  const compat = createEngineCompat({
    importModule: loader({ [TITLE_LLM]: { executeSessionTitleLlm: execute }, [TITLE]: { normalizeSessionTitle: normalize } }, imports),
  })
  const tools = await compat.loadSessionTitleTools()
  assert.deepEqual(tools, { executeSessionTitleLlm: execute, normalizeSessionTitle: normalize })
  assert.ok(Object.isFrozen(tools))
  assert.equal((await compat.loadSessionTitleTools()).executeSessionTitleLlm, execute)
  assert.deepEqual([...imports].sort(), [TITLE, TITLE_LLM].sort())
  assert.equal(imports.length, 2, 'each title module is imported once')

  const noNormalize = createEngineCompat({ importModule: loader({ [TITLE_LLM]: { executeSessionTitleLlm: execute }, [TITLE]: {} }) })
  await assert.rejects(
    noNormalize.loadSessionTitleTools(),
    error => error instanceof EngineCompatError && error.code === ERROR_CODES.EXPORT_MISSING && /@deepseek-ai\/dsh-session-title does not export normalizeSessionTitle/.test(error.message),
  )
  const absent = createEngineCompat({ importModule: loader({}) })
  await assert.rejects(
    absent.loadSessionTitleTools(),
    error => error instanceof EngineCompatError && error.code === ERROR_CODES.LOAD_FAILED && error.cause?.code === 'ERR_MODULE_NOT_FOUND',
  )
})
