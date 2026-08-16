/**
 * Plan capture, tested for the properties that make it safe to run inside somebody
 * else's database connection.
 *
 * The signal is valuable but the blast radius of getting this wrong is a customer's
 * production database, so most of these assert what it *refuses* to do.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { capturePlan, resetPlanCache } from '../src/instrument/explain.js'

/**
 * A runner that records what it was asked, standing in for the *unpatched* query
 * function. capturePlan takes a runner rather than a client precisely so the EXPLAIN
 * cannot re-enter the instrumentation and be traced as a query of its own.
 */
function fakeClient(answer = defaultPlan) {
  const asked = []
  const run = async (sql) => {
    asked.push(sql)
    if (answer instanceof Error) throw answer
    return { rows: [{ 'QUERY PLAN': answer }] }
  }
  return { asked, run }
}

const defaultPlan = [
  {
    Plan: {
      'Node Type': 'Index Scan',
      'Relation Name': 'orders',
      'Index Name': 'orders_user_id_idx',
      'Total Cost': 8.31,
    },
  },
]

test('it explains a read-only statement, and never analyses it', async () => {
  resetPlanCache()
  const c = fakeClient()
  const plan = await capturePlan(c.run, 'select * from orders where user_id = $1', 'k1')

  assert.ok(plan, 'a plan came back')
  assert.equal(c.asked.length, 1)
  assert.match(c.asked[0], /^explain \(generic_plan, format json\) /)
  // ANALYZE would execute the statement — doubling load, and running any write a
  // second time. It must never appear.
  assert.ok(!/analyze/i.test(c.asked[0]), 'EXPLAIN ANALYZE is never issued')
  assert.match(plan.summary, /Index on orders/)
})

test('anything that is not a plain read is refused before it reaches the database', async () => {
  const refused = [
    'update orders set total = 1 where id = $1',
    'delete from orders where id = $1',
    'insert into orders (id) values ($1)',
    'truncate orders',
    'drop table orders',
    'explain select * from orders',
    'select 1; drop table orders',
    'create index concurrently on orders (user_id)',
  ]
  for (const sql of refused) {
    resetPlanCache()
    const c = fakeClient()
    const plan = await capturePlan(c.run, sql, `k-${sql.slice(0, 8)}`)
    assert.equal(plan, null, `should refuse: ${sql}`)
    assert.equal(c.asked.length, 0, `should not have touched the database: ${sql}`)
  }
})

test('a CTE that reads is allowed', async () => {
  resetPlanCache()
  const c = fakeClient()
  assert.ok(await capturePlan(c.run, 'with recent as (select 1) select * from recent', 'k2'))
})

test('the same query is explained once, however often it runs', async () => {
  resetPlanCache()
  const c = fakeClient()
  for (let i = 0; i < 25; i++) {
    await capturePlan(c.run, 'select * from orders where user_id = $1', 'same-key')
  }
  assert.equal(c.asked.length, 1, 'a plan is a property of the query, not of the call')
})

test('a query that cannot be explained is attempted once and then left alone', async () => {
  resetPlanCache()
  const c = fakeClient(new Error('ERROR: could not determine data type of parameter $1'))
  for (let i = 0; i < 5; i++) {
    const plan = await capturePlan(c.run, 'select * from weird where x = $1', 'bad-key')
    assert.equal(plan, null, 'failure is swallowed, never thrown into the caller')
  }
  assert.equal(c.asked.length, 1, 'and not retried on every execution')
})

test('a database error never escapes into the application', async () => {
  resetPlanCache()
  const c = { run: async () => { throw new Error('connection terminated') } }
  // The whole point: an agent must not turn a planning quirk into a failed request.
  await assert.doesNotReject(() => capturePlan(c.run, 'select 1', 'k3'))
})

test('a missing runner is handled rather than assumed', async () => {
  resetPlanCache()
  assert.equal(await capturePlan(null, 'select 1', 'k4'), null)
  assert.equal(await capturePlan({}, 'select 1', 'k5'), null)
})

test('a string-encoded plan is parsed as readily as a parsed one', async () => {
  resetPlanCache()
  // Some drivers hand back QUERY PLAN as text rather than parsed JSON.
  const c = fakeClient(JSON.stringify(defaultPlan))
  const plan = await capturePlan(c.run, 'select 1', 'k6')
  assert.ok(plan, 'the text form is understood too')
  assert.match(plan.summary, /Index on orders/)
})
