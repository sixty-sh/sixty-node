import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  canonicalize,
  rememberStatement,
  planFromDigest,
  apply,
  resetDigestStats,
  isPermanent,
} from '../src/instrument/mysql-stats.js'
import { normalizeSql } from '../src/fingerprint.js'
import { getPlan, resetShared } from '@sixty-sh/core/shared'

/** A digest row as MySQL returns it: keywords upper-cased, backticks kept. */
const digest = (text, counters) => ({ digest_text: text, ...counters })

const counters = ({ calls, sent, examined, noIndex = 0, tmp = 0 }) => ({
  count_star: calls,
  sum_rows_sent: sent,
  sum_rows_examined: examined,
  sum_no_index_used: noIndex,
  sum_created_tmp_disk_tables: tmp,
})

function fresh() {
  resetDigestStats()
  resetShared()
}

// ------------------------------------------------------------------ the join

/*
 * The whole thing rests on this. MySQL's digester and our normalizer both
 * produce "the statement without its literals" and disagree about every cosmetic
 * detail, so if these two do not meet in the middle, nothing downstream ever
 * fires and the failure is completely silent.
 */
test('a MySQL digest and our own normalization agree after canonicalization', () => {
  const ours = normalizeSql(
    "select * from `orders` where `status` = 'open' and id in (1, 2, 3)",
    'mysql'
  )
  const theirs = 'SELECT * FROM `orders` WHERE `status` = ? AND `id` IN (...)'

  assert.equal(canonicalize(ours), canonicalize(theirs))
})

test('case, backticks and spacing are all cosmetic', () => {
  assert.equal(
    canonicalize('SELECT  *  FROM `users`  WHERE  `id` = ?'),
    canonicalize('select * from users where id = ?')
  )
})

test('a truncated digest still matches the statement it truncates', () => {
  // MySQL cuts a long digest off with an ellipsis.
  assert.equal(canonicalize('select a from t where id in (?, ?, ?)'), 'select a from t where id in(?)')
  assert.equal(canonicalize('SELECT a FROM t WHERE id IN (...)'), 'select a from t where id in(?)')
})

// ------------------------------------------------------------------ the arithmetic

test('a query examining thousands of rows per row returned is a missing index', () => {
  const plan = planFromDigest(
    { calls: 400, rowsSent: 400, rowsExamined: 4_000_000, noIndex: 400, tmpDiskTables: 0 },
    'select * from orders where status = ?'
  )

  assert.equal(plan.shape.engine, 'mysql')
  assert.equal(plan.shape.noIndexUsed, true)
  assert.equal(plan.shape.examinedPerRow, 10_000)
  assert.deepEqual(plan.seqScans, ['orders'], 'this is the Seq Scan finding by another name')
  assert.match(plan.summary, /no index used on orders/)
  assert.match(plan.summary, /10000 rows for every row returned/)
})

test('a well-indexed query is recorded without being a finding', () => {
  const plan = planFromDigest(
    { calls: 1000, rowsSent: 1000, rowsExamined: 1000, noIndex: 0, tmpDiskTables: 0 },
    'select * from orders where id = ?'
  )

  assert.equal(plan.shape.noIndexUsed, false)
  assert.equal(plan.shape.examinedPerRow, 1)
  assert.deepEqual(plan.seqScans, [], 'nothing downstream should fire on this')
})

test('a query that returns nothing has still examined everything', () => {
  // Dividing by the real zero reports Infinity; dividing by calls quietly
  // rescales the worst case into something that looks acceptable.
  const plan = planFromDigest(
    { calls: 50, rowsSent: 0, rowsExamined: 500_000, noIndex: 50, tmpDiskTables: 0 },
    'select * from orders where status = ?'
  )

  assert.equal(plan.shape.examinedPerRow, 500_000)
  assert.ok(Number.isFinite(plan.shape.examinedPerRow))
})

test('too few executions is not yet an opinion', () => {
  const plan = planFromDigest(
    { calls: 3, rowsSent: 1, rowsExamined: 90_000, noIndex: 3, tmpDiskTables: 0 },
    'select * from orders where status = ?'
  )
  assert.equal(plan, null, 'a cold buffer pool should not be reported as a missing index')
})

test('a disk spill is worth saying out loud', () => {
  const plan = planFromDigest(
    { calls: 100, rowsSent: 100, rowsExamined: 100, noIndex: 0, tmpDiskTables: 40 },
    'select a from t order by b'
  )
  assert.equal(plan.shape.tmpDiskTables, 40)
  assert.match(plan.summary, /temporary table to disk/)
})

/*
 * The key is what answers "did this change between releases". It has to be
 * stable under the ordinary drift of a live database and move when the execution
 * strategy actually does.
 */
test('the key ignores noise and notices an index being lost', () => {
  const base = { calls: 100, rowsSent: 100, tmpDiskTables: 0 }
  const good = planFromDigest({ ...base, rowsExamined: 100, noIndex: 0 }, 'select a from t where id = ?')
  const drifted = planFromDigest({ ...base, rowsExamined: 118, noIndex: 0 }, 'select a from t where id = ?')
  const lost = planFromDigest({ ...base, rowsExamined: 900_000, noIndex: 100 }, 'select a from t where id = ?')

  assert.equal(good.key, drifted.key, 'an 18% wobble is not a plan change')
  assert.notEqual(good.key, lost.key, 'losing the index is')
})

// ------------------------------------------------------------------ deltas

test('the first poll only establishes a baseline', () => {
  fresh()
  const sql = 'select * from orders where status = ?'
  rememberStatement(sql)

  // These counters are cumulative since the server started, and include traffic
  // from before this process existed.
  const registered = apply([digest(sql, counters({ calls: 900_000, sent: 900_000, examined: 900_000 }))])

  assert.equal(registered, 0)
  assert.equal(getPlan(sql), null, 'a week of somebody else\'s traffic is not this release')
})

test('the second poll reports only what happened in between', () => {
  fresh()
  const sql = 'select * from orders where status = ?'
  rememberStatement(sql)

  apply([digest(sql, counters({ calls: 1000, sent: 1000, examined: 1000, noIndex: 0 }))])
  // Since then: 100 more executions, and every one of them scanned.
  apply([
    digest(sql, counters({ calls: 1100, sent: 1100, examined: 5_001_000, noIndex: 100 })),
  ])

  const plan = getPlan(sql)
  assert.ok(plan, 'the delta crossed the execution threshold')
  assert.equal(plan.shape.noIndexUsed, true)
  assert.equal(plan.shape.samples, 100)
  assert.equal(plan.shape.examinedPerRow, 50_000, 'measured on the delta, not the lifetime total')
})

test('statements this process never ran are ignored', () => {
  fresh()
  const mine = 'select * from orders where id = ?'
  rememberStatement(mine)

  // A shared server carries every application's digests.
  apply([digest('select * from somebody_elses_table where x = ?', counters({ calls: 5000, sent: 1, examined: 9_000_000, noIndex: 5000 }))])
  apply([digest('select * from somebody_elses_table where x = ?', counters({ calls: 9000, sent: 2, examined: 90_000_000, noIndex: 9000 }))])

  assert.equal(getPlan('select * from somebody_elses_table where x = ?'), null)
})

/*
 * Which failures are worth giving up over.
 *
 * Three consecutive failures retire digest polling for the life of the process,
 * which is right for a condition that will still be true in an hour and wrong
 * for weather. A database that goes down and comes back is the ordinary case:
 * counting those would mean three unlucky minutes cost a customer their index
 * diagnostics until the next deploy.
 */
test('a permanent condition is told apart from a bad minute', () => {
  assert.equal(isPermanent({ code: 'ER_TABLEACCESS_DENIED_ERROR' }), true, 'no SELECT on the table')
  assert.equal(isPermanent({ code: 'ER_NO_SUCH_TABLE' }), true, 'performance_schema absent')
  assert.equal(isPermanent({ code: 'ER_DBACCESS_DENIED_ERROR' }), true)
  assert.equal(isPermanent({ message: "Table 'performance_schema.x' doesn't exist" }), true)

  assert.equal(isPermanent({ code: 'PROTOCOL_CONNECTION_LOST' }), false, 'the server restarted')
  assert.equal(isPermanent({ code: 'ECONNREFUSED' }), false, 'it is coming back')
  assert.equal(isPermanent({ code: 'ETIMEDOUT' }), false)
  assert.equal(isPermanent(new Error('Connection lost: The server closed the connection.')), false)
  assert.equal(isPermanent(null), false)
})

test('a server restart rebases instead of reporting negative traffic', () => {
  fresh()
  const sql = 'select * from orders where status = ?'
  rememberStatement(sql)

  apply([digest(sql, counters({ calls: 5000, sent: 5000, examined: 5000 }))])
  // Counters reset; the second poll sees numbers smaller than the first.
  apply([digest(sql, counters({ calls: 12, sent: 12, examined: 12 }))])

  assert.equal(getPlan(sql), null, 'no finding, and no negative delta')

  // And it recovers from the new baseline rather than staying stuck.
  apply([digest(sql, counters({ calls: 212, sent: 212, examined: 2_120_000, noIndex: 200 }))])
  assert.ok(getPlan(sql), 'the next real delta is measured normally')
})
