// node --test js/test/upgrade-boundaries.test.mjs
// W3 decoupling guard: feature plugins must not import dsh's session/tools internals directly.
// Those version-dependent APIs live in @dsh-android/engine-compat only. (plugin-extensions still
// owns its documented manager/market/boot adapter; that is tracked separately in the matrix.)
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const packagesDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'packages')
const forbidden = /@deepseek-ai\/dsh-(?:session(?:-store)?|tools|sdk-jsonrpc-server)(?:['"/]|$)/g

function walk(dir) {
  const out = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walk(full))
    else if (/\.(?:js|mjs|cjs)$/.test(entry.name)) out.push(full)
  }
  return out
}

test('no feature plugin imports dsh session/tools SDK internals outside engine-compat', () => {
  const hits = []
  for (const pkg of fs.readdirSync(packagesDir, { withFileTypes: true })) {
    if (!pkg.isDirectory() || ['engine-compat', 'llm-service-lite'].includes(pkg.name)) continue
    for (const file of walk(path.join(packagesDir, pkg.name))) {
      const text = fs.readFileSync(file, 'utf8')
      for (const m of text.matchAll(forbidden)) {
        const line = text.slice(0, m.index).split('\n').length
        hits.push(`${path.relative(path.join(packagesDir, '..'), file)}:${line}`)
      }
    }
  }
  assert.deepEqual(hits, [], `move these imports into @dsh-android/engine-compat:\n${hits.join('\n')}`)
})

test('engine-compat is the only owner of the session-store / session-fork compatibility code', () => {
  const compat = path.join(packagesDir, 'engine-compat', 'index.js')
  assert.ok(fs.existsSync(compat))
  const text = fs.readFileSync(compat, 'utf8')
  assert.ok(text.includes('dsh-session-store'), 'engine-compat should import the 0.3 session store')
  assert.ok(text.includes('buildForkSeed'), 'engine-compat should own the fork-seed adapter')
})
