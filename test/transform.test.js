import { test } from 'node:test'
import assert from 'node:assert/strict'
import { transformAsync } from '@babel/core'
import plugin from '../src/transform/babel-plugin.js'

const ROOT = '/app'
const FILE = '/app/src/services/orders.js'

async function run(code, opts = {}, filename = FILE) {
  const out = await transformAsync(code, {
    filename,
    babelrc: false,
    configFile: false,
    parserOpts: { sourceType: 'module', plugins: ['typescript', 'jsx'] },
    plugins: [[plugin, { root: ROOT, ...opts }]],
  })
  return out.code
}

test('wraps exported async function declarations without losing hoisting', async () => {
  const code = await run(`
    export async function getUserOrders(id) {
      return db.query('select 1')
    }
  `)
  // the declaration itself must survive as a declaration
  assert.match(code, /export async function getUserOrders\(id\)/)
  // and be reassigned to the wrapped version
  assert.match(code, /getUserOrders = _drift_wrap\("services\/orders\.getUserOrders"/)
  assert.match(code, /import \{ wrap as _drift_wrap \} from "@sixty-sh\/node"/)
})

test('wraps exported async arrow functions in place', async () => {
  const code = await run(`export const listProducts = async (q) => db.query(q)`)
  assert.match(code, /export const listProducts = _drift_wrap\("services\/orders\.listProducts"/)
})

test('wraps default-exported async functions', async () => {
  const code = await run(`export default async function handler(req) { return 1 }`)
  assert.match(code, /export default _drift_wrap\("services\/orders\.handler"/)
})

test('skips sync functions by default, includes them on request', async () => {
  const sync = `export function formatPrice(n) { return n.toFixed(2) }`
  assert.doesNotMatch(await run(sync), /_drift_wrap/)
  assert.match(await run(sync, { includeSync: true }), /_drift_wrap/)
})

test('skips generators and non-exported functions', async () => {
  assert.doesNotMatch(await run(`export async function* stream() { yield 1 }`), /_drift_wrap/)
  assert.doesNotMatch(await run(`async function internal() { return 1 }`), /_drift_wrap/)
})

test('honours @sixty-ignore', async () => {
  const code = await run(`
    // @sixty-ignore
    export async function hotLoop() { return 1 }
  `)
  assert.doesNotMatch(code, /_drift_wrap/)
})

test('never touches node_modules or test files', async () => {
  const src = `export async function f() { return 1 }`
  assert.doesNotMatch(await run(src, {}, '/app/node_modules/lib/index.js'), /_drift_wrap/)
  assert.doesNotMatch(await run(src, {}, '/app/src/orders.test.js'), /_drift_wrap/)
})

test('adds no import when nothing was wrapped', async () => {
  const code = await run(`export const NAME = 'orders'`)
  assert.doesNotMatch(code, /@sixty-sh\/node/)
})

test('handles typescript sources', async () => {
  const code = await run(
    `export async function getUser(id: string): Promise<User> { return db.one(id) }`,
    {},
    '/app/src/services/users.ts'
  )
  assert.match(code, /_drift_wrap\("services\/users\.getUser"/)
})

test('respects include patterns when given', async () => {
  const src = `export async function f() { return 1 }`
  const opts = { include: [/src\/services\//] }
  assert.match(await run(src, opts, '/app/src/services/a.js'), /_drift_wrap/)
  assert.doesNotMatch(await run(src, opts, '/app/src/utils/b.js'), /_drift_wrap/)
})

test('produces runnable code that preserves behaviour', async () => {
  const code = await run(`
    export async function add(a, b) { return a + b }
    export const mul = async (a, b) => a * b
  `)
  // swap the import for a local stub and evaluate
  const runnable = code.replace(
    /import \{ wrap as (\w+) \} from "@sixty-sh\/node";/,
    'const $1 = (name, meta, fn) => { calls.push(name); return fn };'
  )
  const mod = await import(
    'data:text/javascript,' + encodeURIComponent(`const calls = [];\n${runnable}\nexport { calls }`)
  )
  assert.equal(await mod.add(2, 3), 5)
  assert.equal(await mod.mul(2, 3), 6)
  assert.deepEqual(mod.calls.sort(), [
    'services/orders.add',
    'services/orders.mul',
  ])
})
