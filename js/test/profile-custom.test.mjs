// node --test js/test/profile-custom.test.mjs
// W2 candidate: Android owns its custom profile manifest in $DSH_HOME/profiles/android instead of
// patching dsh-official-bundles PROFILE_TEMPLATES (patch 07). dsh 0.3.0 loads a profile whose
// package.json already exists as a custom profile; boot must create/repair that manifest before
// runCli so `--profile android` never falls through to the shipped-template lookup.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ANDROID_PROFILE_BUNDLES, ensureCustomProfile, prepareBoot } from '../packages/plugin-extensions/boot.js'

function tempEnv() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-android-profile-'))
  return {
    root,
    env: {
      DSH_HOME: path.join(root, 'home'),
      DSH_ANDROID_CACHE_DIR: path.join(root, 'cache'),
      DSH_ANDROID_LOCALE: 'en',
    },
  }
}

const bundles = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-sdk-app', '@dsh-android/bundle-android']

test('a fresh Android home gets a custom profile manifest with the expected bundle order', () => {
  const { root, env } = tempEnv()
  try {
    const result = ensureCustomProfile(env)
    assert.equal(result.created, true)
    assert.deepEqual([...ANDROID_PROFILE_BUNDLES], bundles)
    const file = path.join(env.DSH_HOME, 'profiles', 'android', 'package.json')
    assert.ok(fs.existsSync(file), 'custom profile package.json must exist before runCli')
    const manifest = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.equal(manifest.private, true)
    assert.deepEqual(manifest.dsh.profile.bundles, bundles)
    assert.deepEqual(manifest.dependencies, {})
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('an existing custom profile is preserved (installed plugins, bundle order, user fields)', () => {
  const { root, env } = tempEnv()
  try {
    const dir = path.join(env.DSH_HOME, 'profiles', 'android')
    fs.mkdirSync(dir, { recursive: true })
    const existing = {
      name: 'custom-android',
      private: true,
      dependencies: { 'some-plugin': '1.2.3' },
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', 'some-plugin', '@deepseek-ai/dsh-sdk-app', '@dsh-android/bundle-android'] } },
    }
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(existing, null, 2))
    const before = fs.readFileSync(path.join(dir, 'package.json'), 'utf8')
    const result = ensureCustomProfile(env)
    assert.equal(result.created, false)
    assert.equal(result.updated, false)
    assert.equal(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'), before, 'must not rewrite an existing profile')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('prepareBoot creates the custom profile before returning to main.mjs', () => {
  const { root, env } = tempEnv()
  try {
    prepareBoot(env)
    const file = path.join(env.DSH_HOME, 'profiles', 'android', 'package.json')
    assert.ok(fs.existsSync(file))
    const manifest = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.deepEqual(manifest.dsh.profile.bundles, bundles)
    // A second boot keeps the manifest stable and still reports no error.
    prepareBoot(env)
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).dsh.profile.bundles, bundles)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})
