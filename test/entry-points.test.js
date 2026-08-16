/**
 * Every entry point this package publishes must at least load.
 *
 * ── Why this exists ───────────────────────────────────────────────────────
 *
 * `@sixty-sh/browser/proxy` shipped for several releases containing
 *
 *     export { createSixtyProxy as createSixtyProxy }
 *
 * which is a duplicate export and therefore a SyntaxError. The scope rename had
 * been applied to both sides of a back-compat alias, so the line written to keep
 * the *old* name working is the line that stopped the module loading at all —
 * and a module that cannot be parsed exports nothing, so the new name was gone
 * too. Every server importing that route handler crash-looped on startup, and it
 * was found in production, by a deploy, in a different repository.
 *
 * Nothing caught it because nothing imported it. The suites are thorough about
 * the code that does the measuring; the entry points are the seams around it,
 * and a seam is exactly where a syntax error is fatal rather than cosmetic.
 *
 * ── Why every repository carries its own copy ─────────────────────────────
 *
 * The defect is not a property of any one package — it is a property of having
 * entry points that no test imports, and every published package here has some.
 * Each agent is released from its own repository, so each one has to be able to
 * answer the question alone: a check that lived somewhere else would not run in
 * the release that breaks.
 *
 * This asserts loading, not behaviour. That is deliberate: loading is the
 * property no other test here establishes, and it is the one whose absence
 * takes an application down before it serves a request.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8'))

/**
 * The file an `exports` entry resolves to. Conditions are objects here; `default`
 * is the one Node falls back to and the one every consumer eventually reaches,
 * so it is the one worth loading.
 */
function targetOf(entry) {
  if (typeof entry === 'string') return entry
  if (!entry || typeof entry !== 'object') return null
  return entry.default || entry.import || entry.require || null
}

const subpaths = Object.keys(pkg.exports || {})

test('this package declares entry points', () => {
  // A manifest change that emptied the exports map would turn every assertion
  // below into a no-op that still reports green, which is the failure mode a
  // test like this is most prone to.
  assert.ok(subpaths.length > 0, `${pkg.name} has no exports map`)
})

for (const subpath of subpaths) {
  const target = targetOf(pkg.exports[subpath])
  if (!target) continue

  const specifier = pkg.name + (subpath === '.' ? '' : subpath.slice(1))

  test(`${specifier} loads`, async () => {
    const file = resolve(ROOT, target)
    assert.ok(existsSync(file), `${specifier} points at ${target}, which does not exist`)

    // A SyntaxError surfaces here, before anything is destructured off the
    // module — which is the whole point, since a module that will not parse has
    // no exports to check.
    const loaded = await import(file)
    assert.ok(loaded, `${specifier} imported as undefined`)
  })
}
