import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, mkdirSync, symlinkSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { load, initialize } from '../src/hooks.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const pkgRoot = path.resolve(here, '..')

/** Drive the hook the way Node does, with a nextLoad that returns fixed source. */
async function run(file, source, options = {}) {
  await initialize({ root: '/app', ...options })
  const url = `file://${file}`
  const result = await load(url, {}, async () => ({ format: 'module', source, shortCircuit: true }))
  return result.source
}

test('an exported async function is wrapped', async () => {
  const out = await run('/app/src/orders.js', 'export async function loadOrders(n) { return n }')
  assert.match(out, /wrap as _drift_wrap/)
  assert.match(out, /_drift_wrap\("orders\.loadOrders"/)
})

test('the span carries the repo path and the real line, not the display label', async () => {
  // These two are different strings on purpose: "orders" reads well in a feed,
  // and "src/orders.js" is the only one a code link can resolve.
  const out = await run('/app/src/orders.js', '\n\nexport async function loadOrders(n) { return n }')
  assert.match(out, /file: "src\/orders\.js"/)
  assert.match(out, /line: 3/)
})

test('TypeScript is parsed rather than choked on', async () => {
  // The first version of this hook assumed it ran after tsx and received plain
  // JS. It did not, and every .ts file failed on `interface`.
  const src = `interface Order { id: number }
export async function fetchOrders(n: number): Promise<Order[]> { return [] }`
  const out = await run('/app/src/svc.ts', src)
  assert.match(out, /_drift_wrap\("svc\.fetchOrders"/)
  assert.match(out, /file: "src\/svc\.ts"/)
  // Emitted as TypeScript, because whatever runs next is what should compile it.
  assert.match(out, /interface Order/)
})

test('tsx files keep their JSX', async () => {
  const src = `export async function Page(): Promise<JSX.Element> { return <div>hi</div> }`
  const out = await run('/app/src/page.tsx', src)
  assert.match(out, /_drift_wrap\("page\.Page"/)
  assert.match(out, /<div>hi<\/div>/)
})

test('the injected import uses the name the app installed this under', async () => {
  // This package ships under three names — its own, the GitHub Packages name,
  // and an npm alias. Injecting the wrong one puts an unresolvable import into
  // the application's files, which does not degrade: it stops the service.
  const src = 'export async function loadOrders(n) { return n }'
  const out = await run('/app/src/orders.js', src, { runtimeModule: '@drift/node' })
  assert.match(out, /from "@drift\/node"/)
  assert.doesNotMatch(out, /@sixty-sh\/node/)
})

test('node_modules is never transformed', async () => {
  const src = 'export async function x() {}'
  const out = await run('/app/node_modules/lib/index.js', src)
  assert.equal(out, src)
})

test('a file with no exported async function is returned untouched', async () => {
  const src = 'export const NAME = "orders"\n'
  assert.equal(await run('/app/src/const.js', src), src)
})

test('unparseable source runs untransformed instead of failing the load', async () => {
  const src = 'export async function broken( {{{'
  assert.equal(await run('/app/src/broken.js', src), src)
})

test('sync functions stay out unless asked for', async () => {
  const src = 'export function addTax(n) { return n * 1.2 }\nexport async function q() {}'
  const off = await run('/app/src/tax.js', src)
  assert.doesNotMatch(off, /_drift_wrap\("tax\.addTax"/)

  const on = await run('/app/src/tax.js', src, { includeSync: true })
  assert.match(on, /_drift_wrap\("tax\.addTax"/)
})

// End to end: a real child process with the loader registered, proving the
// registration path works and not merely that the transform does.
test('a registered process records function calls, timing and thrown errors', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'drift-hooks-'))
  mkdirSync(path.join(dir, 'src'))
  mkdirSync(path.join(dir, 'node_modules', '@sixty-sh'), { recursive: true })
  symlinkSync(pkgRoot, path.join(dir, 'node_modules', '@sixty-sh', 'node'))
  symlinkSync(path.resolve(pkgRoot, '../core'), path.join(dir, 'node_modules', '@sixty-sh', 'core'))
  // @babel/core is a peer dependency and register.js refuses to instrument
  // without it — correctly, so the fixture has to supply it like a real app.
  const babelPkg = createRequire(import.meta.url).resolve('@babel/core/package.json')
  mkdirSync(path.join(dir, 'node_modules', '@babel'), { recursive: true })
  symlinkSync(path.dirname(babelPkg), path.join(dir, 'node_modules', '@babel', 'core'))
  writeFileSync(path.join(dir, 'package.json'), '{"name":"probe","type":"module","private":true}')

  writeFileSync(path.join(dir, 'src', 'work.js'), `
export async function slow() { await new Promise((r) => setTimeout(r, 12)) }
export async function fails() { throw new Error('no stock record') }
`)
  writeFileSync(path.join(dir, 'main.js'), `
import { init } from '@sixty-sh/node'
import { slow, fails } from './src/work.js'
const state = init({ apiKey: 'probe', service: 'probe', endpoint: 'http://127.0.0.1:1/x' })
await slow()
try { await fails() } catch {}
const out = []
for (const [, op] of state.aggregator.ops) {
  out.push({ name: op.name, kind: op.kind, calls: op.count, errors: op.errors,
             ms: Math.round(op.duration.quantile(0.5)),
             err: [...op.errorSamples.keys()][0] || null })
}
console.log('RESULT' + JSON.stringify(out))
`)

  const stdout = execFileSync(
    process.execPath,
    ['--import', '@sixty-sh/node/register', 'main.js'],
    { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
  )
  const ops = JSON.parse(stdout.split('RESULT')[1].split('\n')[0])
  const by = Object.fromEntries(ops.map((o) => [o.name, o]))

  assert.ok(by['work.slow'], `expected work.slow, got ${ops.map((o) => o.name).join(', ')}`)
  assert.equal(by['work.slow'].kind, 'function')
  assert.ok(by['work.slow'].ms >= 10, `expected real timing, got ${by['work.slow'].ms}ms`)
  assert.equal(by['work.slow'].errors, 0)

  assert.equal(by['work.fails'].errors, 1)
  assert.match(by['work.fails'].err, /Error: no stock record/)
})
