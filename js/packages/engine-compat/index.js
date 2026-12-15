// @dsh-android/engine-compat — the single place that knows which dsh version's internal APIs exist.
//
// dsh 0.3.0 split the event-sourced session runtime in two: @deepseek-ai/dsh-session keeps the
// definitions, validators and fork-seed builder (`buildForkSeed`, `buildSessionHeader`, ...), while
// @deepseek-ai/dsh-session-store now owns the live `Session` class, `SessionStore` and the
// `appendPluginRecord` writer. 0.2.2 exported `Session`, `SessionStore` and `appendPluginRecord`
// from @deepseek-ai/dsh-session, and its fork seed was also reachable at the
// `@deepseek-ai/dsh-session/fork` subpath (removed in 0.3.0). Feature plugins import this package
// through the sibling relative path `../engine-compat/index.js` (in the built engine both live under
// node_modules/@dsh-android/) and never name a version-dependent engine module themselves.
//
// Loading is lazy and cached: the first call imports the modules a runtime has, later calls reuse
// the same promise. Failures are explicit. A missing package is a version signal only when the
// package itself is absent (0.2.2 has no session-store); a broken module, a missing export or a
// failed append rejects with an EngineCompatError carrying a `code` and the original `cause`, and is
// never turned into a silent no-op or a fallback write. 0.3.0's move of `appendPluginRecord` was
// previously hidden by `.catch(() => null)` in plugin-guard; the guard's callers catch the rejection
// and log a warning.
//
// `createEngineCompat({ importModule })` is the test seam: unit tests inject module objects, while
// the named exports below are bound to a default instance that uses real dynamic imports.

/** The engine packages resolved by this adapter (never imported by feature plugins directly). */
const SESSION = '@deepseek-ai/dsh-session'
const SESSION_STORE = '@deepseek-ai/dsh-session-store'
const AGENT = '@deepseek-ai/dsh-agent'
const SESSION_TITLE = '@deepseek-ai/dsh-session-title'
const SESSION_TITLE_LLM = '@deepseek-ai/dsh-session-title-llm'

/** Codes carried by an EngineCompatError (`error.code`). */
export const ERROR_CODES = Object.freeze({
  /** A module could not be imported (other than the optional session-store being absent). */
  LOAD_FAILED: 'ENGINE_COMPAT_LOAD_FAILED',
  /** Neither the 0.3 nor the 0.2.2 session runtime layout is usable. */
  RUNTIME_UNAVAILABLE: 'ENGINE_COMPAT_RUNTIME_UNAVAILABLE',
  /** A module loaded, but is missing a function this adapter (or its caller) needs. */
  EXPORT_MISSING: 'ENGINE_COMPAT_EXPORT_MISSING',
  /** `appendPluginRecord` reached the engine writer and the writer refused the record. */
  APPEND_FAILED: 'ENGINE_COMPAT_APPEND_FAILED',
})

/** Explicit failure of an engine-compat operation; `cause` keeps the engine's original error. */
export class EngineCompatError extends Error {
  constructor(message, { code = ERROR_CODES.LOAD_FAILED, cause } = {}) {
    super(message, cause === undefined ? undefined : { cause })
    this.name = 'EngineCompatError'
    this.code = code
  }
}

const messageOf = error => (error instanceof Error ? error.message : String(error))
const MODULE_NOT_FOUND_CODES = new Set(['ERR_MODULE_NOT_FOUND', 'MODULE_NOT_FOUND'])

/**
 * Whether [error] says that the package [specifier] itself is not installed. A missing transitive
 * dependency of an installed package also surfaces as ERR_MODULE_NOT_FOUND, but names that other
 * package in its message; treating it as "this engine has no session-store" would silently downgrade
 * a broken 0.3 install to the 0.2.2 path, so it is deliberately not matched here.
 */
function isMissingPackage(error, specifier) {
  if (!MODULE_NOT_FOUND_CODES.has(error?.code)) return false
  const message = String(error?.message ?? '')
  return message.includes(`'${specifier}'`) || message.includes(`"${specifier}"`)
}

/** A function export [name] of [module], or an explicit error naming the package that lacks it. */
function exportOf(module, name, packageName) {
  const value = module?.[name]
  if (typeof value !== 'function') {
    throw new EngineCompatError(`${packageName} does not export ${name}; this dsh runtime is not compatible with @dsh-android/engine-compat`, {
      code: ERROR_CODES.EXPORT_MISSING,
    })
  }
  return value
}

/** The header must belong to the session it is validated for, in both engine layouts. */
function assertHeaderId(id, header) {
  if (header === null || typeof header !== 'object' || header.id !== id) {
    throw new Error(`session header id ${JSON.stringify(header?.id)} does not match session id ${JSON.stringify(id)}`)
  }
}

/**
 * 0.3.0 runtime: `Session`/`SessionStore`/`appendPluginRecord`/`validateSessionLog` come from
 * @deepseek-ai/dsh-session-store; `buildForkSeed` stays in @deepseek-ai/dsh-session's main entry.
 */
function storeRuntime(session, store) {
  const buildForkSeed = exportOf(session, 'buildForkSeed', SESSION)
  const Session = exportOf(store, 'Session', SESSION_STORE)
  const SessionStore = exportOf(store, 'SessionStore', SESSION_STORE)
  const appendPluginRecord = exportOf(store, 'appendPluginRecord', SESSION_STORE)
  const validateSessionLog = exportOf(store, 'validateSessionLog', SESSION_STORE)
  return Object.freeze({
    engine: '0.3',
    buildForkSeed,
    Session,
    SessionStore,
    appendPluginRecord,
    /**
     * Validate a fork seed exactly as 0.3.0 Session construction does, without publishing one:
     * `validateSessionLog` runs the same two stages `Session.fromData` runs (header/envelope/
     * sequence/inherited-cut checks, then surface replay with the store's message projections).
     * @throws on the first invalid header field, seed event, inherited cut or surface transition.
     */
    validateForkSeed: (id, seed, header, inherited, projections) => {
      assertHeaderId(id, header)
      validateSessionLog(header, seed, inherited, undefined, projections ?? [])
    },
  })
}

/**
 * 0.2.2 runtime: everything lives in @deepseek-ai/dsh-session's main entry; a fork seed is
 * validated by constructing a detached `Session` (the same seed validation a live Session runs),
 * which is then discarded.
 */
function legacyRuntime(session) {
  const buildForkSeed = exportOf(session, 'buildForkSeed', SESSION)
  const Session = exportOf(session, 'Session', SESSION)
  const SessionStore = exportOf(session, 'SessionStore', SESSION)
  const appendPluginRecord = exportOf(session, 'appendPluginRecord', SESSION)
  return Object.freeze({
    engine: '0.2',
    buildForkSeed,
    Session,
    SessionStore,
    appendPluginRecord,
    /** Validate a fork seed with 0.2.2's `Session.create(id, seed, header, inherited, projections)`. */
    validateForkSeed: (id, seed, header, inherited, projections) => {
      assertHeaderId(id, header)
      Session.create(id, seed, header, inherited, projections ?? [])
    },
  })
}

/** Load one module lazily and cache the successful import (a failed import is retried next call). */
async function importCached(load, modules, specifier) {
  let pending = modules.get(specifier)
  if (pending === undefined) {
    pending = Promise.resolve().then(() => load(specifier))
    modules.set(specifier, pending)
    // Keep the cache to successes only; also marks the original rejection handled for Node.
    pending.catch(() => { if (modules.get(specifier) === pending) modules.delete(specifier) })
  }
  return pending
}

/**
 * Probe the installed runtime: 0.3.0 is recognised by @deepseek-ai/dsh-session-store being
 * importable; when that package itself is absent, fall back to the 0.2.2 single-package layout.
 */
async function discoverRuntime(load, modules) {
  let store
  let storeMissing
  try {
    store = await importCached(load, modules, SESSION_STORE)
  } catch (error) {
    if (!isMissingPackage(error, SESSION_STORE)) {
      throw new EngineCompatError(`cannot load ${SESSION_STORE}: ${messageOf(error)}`, {
        code: ERROR_CODES.LOAD_FAILED,
        cause: error,
      })
    }
    storeMissing = error
  }
  let session
  try {
    session = await importCached(load, modules, SESSION)
  } catch (error) {
    if (storeMissing !== undefined) {
      throw new EngineCompatError(`no compatible dsh session runtime: ${SESSION_STORE} is not installed and ${SESSION} failed to load: ${messageOf(error)}`, {
        code: ERROR_CODES.RUNTIME_UNAVAILABLE,
        cause: error,
      })
    }
    throw new EngineCompatError(`cannot load ${SESSION}: ${messageOf(error)}`, {
      code: ERROR_CODES.LOAD_FAILED,
      cause: error,
    })
  }
  return store === undefined ? legacyRuntime(session) : storeRuntime(session, store)
}

/**
 * Build an adapter over an injectable module loader.
 * @param options.importModule - `specifier => Promise<module>`; real dynamic `import()` by default.
 */
export function createEngineCompat({ importModule: importFrom = specifier => import(specifier) } = {}) {
  const modules = new Map()
  let runtimePromise

  const loadModule = specifier => importCached(importFrom, modules, specifier)

  /** Import a module this adapter always needs; a missing module is an explicit compat failure. */
  const loadRequiredModule = async specifier => {
    try {
      return await loadModule(specifier)
    } catch (error) {
      throw new EngineCompatError(`cannot load ${specifier}: ${messageOf(error)}`, {
        code: ERROR_CODES.LOAD_FAILED,
        cause: error,
      })
    }
  }

  /**
   * The session runtime in use, loaded once per adapter instance:
   * `{ engine: '0.3' | '0.2', buildForkSeed, Session, SessionStore, appendPluginRecord, validateForkSeed }`.
   * `engine: '0.3'` is the split layout (dsh-session + dsh-session-store); `'0.2'` is 0.2.2's
   * single-package layout. A failed probe is not cached, so a later call may succeed.
   */
  const loadSessionRuntime = () => {
    if (runtimePromise === undefined) {
      const pending = discoverRuntime(importFrom, modules)
      runtimePromise = pending
      pending.catch(() => { if (runtimePromise === pending) runtimePromise = undefined })
    }
    return runtimePromise
  }

  /**
   * Append an ignorable plugin record through the engine's own writer: 0.3.0's
   * `@deepseek-ai/dsh-session-store.appendPluginRecord`, else 0.2.2's
   * `@deepseek-ai/dsh-session.appendPluginRecord`. Resolves to the committed seq.
   * Rejects loudly (EngineCompatError with `cause`) when the runtime or writer fails; it never
   * swallows the error and never retries the other layout's writer.
   */
  const appendPluginRecord = async (session, type, data) => {
    const runtime = await loadSessionRuntime()
    try {
      return runtime.appendPluginRecord(session, type, data)
    } catch (error) {
      if (error instanceof EngineCompatError) throw error
      throw new EngineCompatError(`appendPluginRecord(${JSON.stringify(type)}) failed: ${messageOf(error)}`, {
        code: ERROR_CODES.APPEND_FAILED,
        cause: error,
      })
    }
  }

  /**
   * Validate a fork seed against the runtime's own rules; rejects with the engine's validation
   * error (not wrapped) when the header, seed prefix, inherited cut or surface replay is invalid.
   */
  const validateForkSeed = async (id, seed, header, inherited, projections) => {
    const runtime = await loadSessionRuntime()
    return runtime.validateForkSeed(id, seed, header, inherited, projections)
  }

  /**
   * dsh's `installModelSelection` from @deepseek-ai/dsh-agent (still exported unchanged by 0.3.0);
   * loaded on first use and cached.
   */
  const loadModelSelectionInstaller = async () => exportOf(await loadRequiredModule(AGENT), 'installModelSelection', AGENT)

  /**
   * dsh-session-title-llm's `executeSessionTitleLlm` and dsh-session-title's `normalizeSessionTitle`
   * (both still exported unchanged by 0.3.0); loaded on first use and cached.
   */
  const loadSessionTitleTools = async () => {
    const [llm, titles] = await Promise.all([loadRequiredModule(SESSION_TITLE_LLM), loadRequiredModule(SESSION_TITLE)])
    return Object.freeze({
      executeSessionTitleLlm: exportOf(llm, 'executeSessionTitleLlm', SESSION_TITLE_LLM),
      normalizeSessionTitle: exportOf(titles, 'normalizeSessionTitle', SESSION_TITLE),
    })
  }

  return Object.freeze({
    loadSessionRuntime,
    appendPluginRecord,
    validateForkSeed,
    loadModelSelectionInstaller,
    loadSessionTitleTools,
  })
}

/** Default adapter used by the plugins (real dynamic imports, cached per process). */
export const {
  loadSessionRuntime,
  appendPluginRecord,
  validateForkSeed,
  loadModelSelectionInstaller,
  loadSessionTitleTools,
} = createEngineCompat()
