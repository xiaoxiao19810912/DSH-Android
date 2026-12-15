// node --test js/test/upgrade-manifest.test.mjs
// W0 decoupling guard: every upstream patch is classified, owned, tested and either active or
// explicitly retired. This is the machine-checkable half of the upgrade plan's patch budget.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const jsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const patchesDir = path.join(jsDir, 'patches')
const manifestPath = path.join(patchesDir, 'manifest.json')
const enginePkg = JSON.parse(fs.readFileSync(path.join(jsDir, 'engine/package.json'), 'utf8'))
const pinned = enginePkg.dependencies['@deepseek-ai/dsh']

const readManifest = () => JSON.parse(fs.readFileSync(manifestPath, 'utf8'))

test('patch manifest exists and is pinned to the engine version', () => {
  assert.ok(fs.existsSync(manifestPath), 'js/patches/manifest.json is required by the upgrade plan (W0)')
  const manifest = readManifest()
  assert.equal(manifest.schema, 1)
  assert.equal(manifest.engine, pinned, 'manifest.engine must equal js/engine/package.json dsh pin')
})

test('every shipped patch is classified with an owner, targets and a test or a retirement reason', () => {
  const manifest = readManifest()
  const files = fs.readdirSync(patchesDir).filter(f => f.endsWith('.patch')).sort()
  assert.ok(files.length > 0)
  const entries = Object.entries(manifest.patches ?? {})
  const known = new Set(entries.map(([id]) => id))
  for (const file of files) {
    const id = file.replace(/\.patch$/, '')
    assert.ok(known.has(id), `patch ${file} is not classified in js/patches/manifest.json`)
  }
  for (const [id, entry] of entries) {
    assert.ok(typeof entry.class === 'string' && ['A', 'B', 'C', 'D'].includes(entry.class), `${id}: class must be A/B/C/D`)
    assert.ok(typeof entry.owner === 'string' && entry.owner.length > 0, `${id}: owner is required`)
    assert.ok(typeof entry.purpose === 'string' && entry.purpose.length > 0, `${id}: purpose is required`)
    assert.ok(Array.isArray(entry.targets) && entry.targets.length > 0, `${id}: targets are required`)
    assert.equal(entry.status, files.includes(`${id}.patch`) ? 'active' : 'retired', `${id}: status must match whether the patch file ships`)
    if (entry.status === 'active') {
      assert.ok(Array.isArray(entry.tests) && entry.tests.length > 0, `${id}: active patches name at least one test/command`)
      assert.ok(typeof entry.upstream === 'string' && entry.upstream.length > 0, `${id}: upstream/retirement plan is required`)
    } else {
      assert.ok(typeof entry.reason === 'string' && entry.reason.length > 0, `${id}: retired patches state why`)
    }
  }
})

test('the upgrade retires timeZone patch 11 and profile-template patch 07 (candidates approved in plan v2)', () => {
  const manifest = readManifest()
  for (const id of ['07-android-profile-template', '11-sdk-prompt-time-zone']) {
    assert.equal(manifest.patches?.[id]?.status, 'retired', `${id} must be retired, not shipped`)
    assert.equal(fs.existsSync(path.join(patchesDir, `${id}.patch`)), false, `${id}.patch must be removed from the shipped patch set`)
  }
})

test('the engine pin is dsh 0.3.0-rc.2 and every Android package follows it', () => {
  assert.equal(pinned, '0.3.0-rc.2')
  for (const entry of fs.readdirSync(path.join(jsDir, 'packages'), { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue
    const pkg = JSON.parse(fs.readFileSync(path.join(jsDir, 'packages', entry.name, 'package.json'), 'utf8'))
    if (pkg.engines?.dsh !== undefined) assert.equal(pkg.engines.dsh, pinned, `${entry.name}: engines.dsh must follow the engine pin`)
  }
})
