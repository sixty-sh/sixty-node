/**
 * The plan reducer, tested on the two things it has to get right:
 * it must ignore what moves on its own, and notice what only changes for a reason.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { planShape, planKey, sequentialScans } from '../src/plan.js'

/** An EXPLAIN (FORMAT JSON) result, trimmed to the fields we care about. */
const indexScan = (overrides = {}) => [
  {
    Plan: {
      'Node Type': 'Index Scan',
      'Relation Name': 'orders',
      'Index Name': 'orders_user_id_idx',
      'Scan Direction': 'Forward',
      'Index Cond': '(user_id = $1)',
      'Startup Cost': 0.29,
      'Total Cost': 8.31,
      'Plan Rows': 30,
      'Plan Width': 64,
      ...overrides,
    },
  },
]

const seqScan = [
  {
    Plan: {
      'Node Type': 'Seq Scan',
      'Relation Name': 'orders',
      Filter: '(user_id = $1)',
      'Startup Cost': 0,
      'Total Cost': 4821.5,
      'Plan Rows': 30000,
      'Plan Width': 64,
    },
  },
]

test('estimates are discarded, so a plan does not "change" after every autovacuum', () => {
  const a = planShape(indexScan())
  const b = planShape(indexScan({ 'Total Cost': 912.4, 'Plan Rows': 41000, 'Plan Width': 71 }))

  assert.equal(planKey(a.shape), planKey(b.shape), 'costs and row estimates do not affect identity')
  // And they are genuinely gone rather than merely ignored by the comparison.
  const serialised = JSON.stringify(a.shape)
  for (const noisy of ['Total Cost', 'Plan Rows', 'Plan Width', 'Startup Cost']) {
    assert.ok(!serialised.includes(noisy), `${noisy} leaked into the shape`)
  }
})

test('losing an index is a different shape', () => {
  const before = planShape(indexScan())
  const after = planShape(seqScan)
  assert.notEqual(planKey(before.shape), planKey(after.shape))
  assert.match(before.summary, /Index on orders/)
  assert.match(after.summary, /Seq on orders/)
})

test('no value can reach the shape, only the fact that a condition exists', () => {
  const shape = planShape(indexScan())
  const serialised = JSON.stringify(shape.shape)
  // Generic plans carry placeholders rather than values, but recording presence
  // instead of text keeps that true by construction.
  assert.ok(!serialised.includes('user_id = $1'), 'condition text is not kept')
  assert.equal(shape.shape.IndexCond, true, 'its existence is')
})

test('key order does not decide identity', () => {
  const a = planShape(indexScan())
  const reordered = {
    Plan: {
      'Plan Width': 64,
      'Index Cond': '(user_id = $1)',
      'Scan Direction': 'Forward',
      'Index Name': 'orders_user_id_idx',
      'Relation Name': 'orders',
      'Node Type': 'Index Scan',
    },
  }
  assert.equal(planKey(a.shape), planKey(planShape([reordered]).shape))
})

test('nested plans keep their structure, and scans are collected across it', () => {
  const nested = [
    {
      Plan: {
        'Node Type': 'Aggregate',
        Strategy: 'Hashed',
        Plans: [
          {
            'Node Type': 'Hash Join',
            'Join Type': 'Inner',
            'Hash Cond': '(o.user_id = u.id)',
            Plans: [
              { 'Node Type': 'Seq Scan', 'Relation Name': 'orders' },
              { 'Node Type': 'Index Scan', 'Relation Name': 'users', 'Index Name': 'users_pkey' },
            ],
          },
        ],
      },
    },
  ]
  const s = planShape(nested)
  assert.equal(s.shape['Node Type'], 'Aggregate')
  assert.equal(s.shape.Plans[0]['Join Type'], 'Inner')
  assert.deepEqual(s.scans, ['Seq Scan orders', 'Index Scan users using users_pkey'])
  assert.match(s.summary, /Aggregate over/)
})

test('sequential scans are reported, not judged', () => {
  // Whether a Seq Scan is a problem depends on row counts the plan does not know,
  // so this reports the fact and leaves the verdict to the detector.
  assert.deepEqual(sequentialScans(planShape(seqScan).shape), ['orders'])
  assert.deepEqual(sequentialScans(planShape(indexScan()).shape), [])
})

test('malformed or empty input yields null rather than throwing', () => {
  for (const bad of [null, undefined, {}, [], [{}], 'nope']) {
    assert.equal(planShape(bad), null, `${JSON.stringify(bad)} should not produce a shape`)
  }
})

test('a pathological plan cannot become a pathological payload', () => {
  // A deeply recursive plan (a large UNION chain, say) must be bounded.
  let node = { 'Node Type': 'Seq Scan', 'Relation Name': 'deep' }
  for (let i = 0; i < 200; i++) node = { 'Node Type': 'Append', Plans: [node] }
  const s = planShape([{ Plan: node }])
  assert.ok(s, 'still produces a shape')
  assert.ok(JSON.stringify(s.shape).length < 20_000, 'bounded in size')
})

test('an index scan is not reported as a sequential one', () => {
  // The bug this pins: `scans` collects every node matching /Scan/, which
  // includes "Index Scan" and "Bitmap Heap Scan". That array was stored in a
  // column named seq_scans, so a primary-key lookup returning one row was
  // reported to the user as reading a table without an index.
  const shaped = planShape(indexScan())
  assert.ok(shaped.scans.length > 0, 'the index scan is still described')
  assert.deepEqual(shaped.seqScans, [], 'but it is not a sequential scan')
})

test('a sequential scan is reported as one', () => {
  const shaped = planShape(seqScan)
  assert.deepEqual(shaped.seqScans, ['orders'])
})

test('a plan mixing both reports only the sequential half', () => {
  const mixed = [{
    Plan: {
      'Node Type': 'Hash Join',
      Plans: [
        { 'Node Type': 'Seq Scan', 'Relation Name': 'orders' },
        { 'Node Type': 'Index Scan', 'Relation Name': 'users', 'Index Name': 'users_pkey' },
      ],
    },
  }]
  const shaped = planShape(mixed)
  assert.deepEqual(shaped.seqScans, ['orders'])
  assert.equal(shaped.scans.length, 2, 'both are still available for the summary')
})
