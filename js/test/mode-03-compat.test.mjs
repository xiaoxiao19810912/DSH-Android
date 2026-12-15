// node --test js/test/mode-03-compat.test.mjs
// W3 security regression: dsh 0.3.0's tools registry has names(scope)/visible/getAll, not the
// 0.2.2 view(scope)/schemas() pair. Mode restrictions must still be installed; an empty list must
// never be silently treated as "nothing to deny".
import test from 'node:test'
import assert from 'node:assert/strict'
import { apply, normalizeMode, RECORD_TYPE } from '../packages/plugin-mode/index.js'

const BUILTIN = ['bash', 'job_list', 'read', 'glob', 'grep', 'write', 'edit', 'web_search', 'web_fetch', 'subagent', 'skill', 'ask_user_question', 'todo_write']
const DEVICE = { file_list: { name: 'file_list', group: 'files' }, screen_tap: { name: 'screen_tap', group: 'screen' } }
const CHAT = { id: 'chat', name: '只聊天', prompt: 'Just talk.', deviceGroups: [], tools: ['web'], skills: false }
const CODE = { id: 'code', name: '编程', prompt: 'Code.', deviceGroups: ['files'], tools: ['shell', 'files_read', 'files_write', 'web', 'subagent'], skills: true }

/** 0.3.0 shape: names(scope) -> { restrictable: Set, known: Set }; no view(), no schemas(). */
function compatHarness() {
  const handlers = new Map()
  const guards = []
  const agents = []
  const records = []
  const registered = new Map()
  const services = new Map()
  const on = (event, fn) => { handlers.set(event, [...(handlers.get(event) ?? []), fn]); return () => {} }
  const namesOf = () => [...BUILTIN, ...Object.keys(DEVICE), ...registered.keys()]
  const ctx = {
    on,
    get(name) {
      if (name === 'agents') return { list: () => agents }
      if (name === 'androidBridge') return { descriptorOf: n => DEVICE[n] }
      return services.get(name)
    },
    provide: (name, value) => services.set(name, value),
    tools: {
      register: def => { registered.set(def.name, def); return () => registered.delete(def.name) },
      get: (name, scope) => {
        if (!namesOf().includes(name)) return undefined
        if (scope?.scope?.restrictions.some(r => r.deny.includes(name))) return undefined
        return registered.get(name) ?? { name, description: `${name} does things. More text.` }
      },
      names: () => ({ restrictable: new Set(namesOf()), known: new Set(namesOf()) }),
      guard: g => { guards.push(g); return () => {} },
    },
  }
  const makeAgent = (id, parent) => {
    const scope = { restrictions: [], sections: [] }
    const agent = {
      id,
      session: { id, header: parent === undefined ? {} : { parentSession: parent }, seq: 0, eventAt: () => undefined },
      scope,
      ctx: {
        tools: { restrict: f => { const entry = { deny: [...f.deny] }; scope.restrictions.push(entry); return () => { scope.restrictions.splice(scope.restrictions.indexOf(entry), 1) } } },
        systemPrompt: { section: s => { scope.sections.push(s); return () => { scope.sections.splice(scope.sections.indexOf(s), 1) } } },
      },
    }
    agents.push(agent)
    return agent
  }
  apply(ctx, { appendRecord: (session, type, data) => { records.push({ session: session.id, type, data }) }, deferTools: false })
  const method = name => handlers.get('sdk-extensions/resolve').map(h => h(name)).find(Boolean)
  const emit = (event, ...args) => { for (const h of handlers.get(event) ?? []) h(...args) }
  const guard = exec => guards.map(g => g(exec)).find(r => r !== undefined)
  return { method, emit, guard, makeAgent, registered, records }
}

test('0.3.0 tools.names(): a chat mode still denies shell/file/device/skill tools', async () => {
  const h = compatHarness()
  await h.method('android/session/mode')({ sessionId: 's1', mode: CHAT })
  const root = h.makeAgent('s1')
  h.emit('agent/created', { agent: root })
  assert.equal(root.scope.restrictions.length, 1, 'restriction must be installed using the 0.3 names() API')
  const denied = root.scope.restrictions[0].deny
  for (const n of ['bash', 'read', 'write', 'skill', 'subagent', 'file_list', 'screen_tap']) assert.ok(denied.includes(n), `${n} should be denied in chat mode`)
  for (const n of ['web_search', 'web_fetch', 'ask_user_question']) assert.ok(!denied.includes(n), `${n} should stay available in chat mode`)
  assert.equal(h.guard({ name: 'bash', agent: root }) !== undefined, true, 'mode backstop guard must be active')
  assert.equal(h.guard({ name: 'web_fetch', agent: root }), undefined)
})

test('0.3.0 tools.names(): a custom mode only denies what it excludes, and records the mode', async () => {
  const h = compatHarness()
  await h.method('android/session/mode')({ sessionId: 's2', mode: { ...CODE, tools: ['web', 'files_read'] } })
  const root = h.makeAgent('s2')
  h.emit('agent/created', { agent: root })
  assert.equal(root.scope.restrictions.length, 1)
  const denied = root.scope.restrictions[0].deny
  assert.ok(denied.includes('bash'))
  assert.ok(denied.includes('write'))
  assert.ok(denied.includes('edit'))
  assert.ok(!denied.includes('read'))
  assert.ok(!denied.includes('web_fetch'))
  await new Promise(r => setImmediate(r))
  assert.deepEqual(h.records.map(r => [r.type, r.data.id]), [[RECORD_TYPE, 'code']])
})
