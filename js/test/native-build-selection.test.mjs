// node --test js/test/native-build-selection.test.mjs
// CI regression guard: the linked libnode.so must be selected explicitly. A wildcard such as
// `find -name 'libnode.so*' | head -1` is filesystem-order dependent and may pick the linker's
// text `libnode.so.TOC`, which made llvm-strip fail on the GitHub runner (run 49559164965).
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const buildSh = fs.readFileSync(path.join(repo, 'native', 'build.sh'), 'utf8')
const buildCode = buildSh.split('\n').filter((line) => !line.trim().startsWith('#')).join('\n')
const workflow = fs.readFileSync(path.join(repo, '.github', 'workflows', 'native-node.yml'), 'utf8')

test('native/build.sh selects the linked libnode.so explicitly, never libnode.so* (TOC)', () => {
  assert.match(buildCode, /local so="out\/Release\/lib\/libnode\.so"/)
  assert.doesNotMatch(buildCode, /-name ['"]libnode\.so\*['"]/)
  assert.match(buildCode, /-name ['"]libnode\.so['"]/)
  // The fallback must stay deterministic when both libnode.so and libnode.so.TOC exist.
  assert.match(buildCode, /find out\/Release -maxdepth 2 -type f -name 'libnode\.so' \| LC_ALL=C sort \| head -1/)
})

test('native workflow builds on arm64, packages the new key and publishes only on fork', () => {
  assert.match(workflow, /runs-on: ubuntu-24\.04-arm/)
  assert.match(workflow, /TAG="\$\(bash native\/prebuilt\.sh key\)"/)
  assert.match(workflow, /gh release view "\$TAG" --repo "\$GH_REPO"/)
  assert.match(workflow, /GH_REPO: \$\{\{ github\.repository \}\}/)
})
