/**
 * The adapters against real database servers.
 *
 * Everything else in this directory tests the adapters against fakes, which is
 * the only way to cover error paths and exhaustion cheaply — and which is also
 * how three real defects survived a full green suite:
 *
 *   - `findOne` is served by `find` inside the MongoDB driver, so every read
 *     reported as two database calls and doubled the fanout of the function
 *     around it — manufacturing the N+1 finding the product exists to report.
 *   - A `for await` that runs to completion never sees `next()` return null and
 *     never reaches the driver's `close()`, so the most ordinary way to consume
 *     a cursor emitted no span at all.
 *   - postgres.js issues its own `pg_catalog.pg_type` query on connect, which
 *     appeared in the feed as an operation no line of the customer's code wrote.
 *
 * A fake is written by the same person, on the same day, with the same
 * assumptions as the code it stands in for. These tests exist for the
 * assumptions that turn out to be wrong.
 *
 * They skip themselves when the servers are not running, so `pnpm test` works on
 * any machine. To run them:
 *
 *   docker run -d -p 3307:3306 -e MYSQL_ROOT_PASSWORD=drift mysql:8
 *   docker run -d -p 27018:27017 mongo:7
 *   pnpm db:up
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setSpanSink, storage, startSpan, endSpan, KIND } from '../src/tracer.js'
import { instrumentMysql2, resetMysql2Instrumentation } from '../src/instrument/mysql2.js'
import { instrumentMongodb, resetMongodbInstrumentation } from '../src/instrument/mongodb.js'
import {
  instrumentPostgresJs,
  resetPostgresJsInstrumentation,
} from '../src/instrument/postgres-js.js'
import {
  rememberStatement,
  canonicalize,
  apply,
  resetDigestStats,
} from '../src/instrument/mysql-stats.js'
import { normalizeSql } from '../src/fingerprint.js'
import { getPlan, resetShared } from '@sixty-sh/core/shared'
import { resetPlanCache } from '../src/instrument/explain.js'
import net from 'node:net'

const MYSQL = { host: '127.0.0.1', port: Number(process.env.SIXTY_TEST_MYSQL_PORT || 3307),
  user: process.env.SIXTY_TEST_MYSQL_USER || 'root',
  password: process.env.SIXTY_TEST_MYSQL_PASSWORD || 'drift' }
const MONGO_URL = process.env.SIXTY_TEST_MONGO_URL || 'mongodb://127.0.0.1:27018'
const PG_URL = process.env.DATABASE_URL || 'postgres://drift:drift@localhost:5433/drift'

/** Is anything listening? Short, so a machine without servers loses no time. */
function reachable(host, port, timeout = 1200) {
  return new Promise((resolve) => {
    const socket = new net.Socket()
    const done = (ok) => { socket.destroy(); resolve(ok) }
    socket.setTimeout(timeout)
    socket.once('connect', () => done(true))
    socket.once('timeout', () => done(false))
    socket.once('error', () => done(false))
    socket.connect(port, host)
  })
}

const portOf = (url) => Number(new URL(url).port)
const hostOf = (url) => new URL(url).hostname

const spans = []
const listen = () => { spans.length = 0; setSpanSink((s) => spans.push(s)) }
const take = () => spans.splice(0, spans.length)

// ─────────────────────────────────────────────────────────────────── MySQL

const mysqlUp = await reachable(MYSQL.host, MYSQL.port)
const skipMysql = mysqlUp ? false : `no MySQL on ${MYSQL.host}:${MYSQL.port}`

test('mysql2 against a real server', { skip: skipMysql }, async (t) => {
  const mysql = (await import('mysql2')).default
  const promise = (await import('mysql2/promise')).default
  resetMysql2Instrumentation()
  resetDigestStats()
  listen()
  assert.equal(instrumentMysql2(mysql, { measureBytes: true, digestStats: false }), true)

  const conn = await promise.createConnection({ ...MYSQL, database: 'mysql' })
  t.after(async () => {
    await conn.query('drop database if exists sixty_it').catch(() => {})
    await conn.end().catch(() => {})
    setSpanSink(() => {})
  })

  // Dropped first, not only afterwards: a previous run that crashed — or was
  // killed by the chaos script — leaves this behind, and a test that inherits
  // its rows measures something nobody wrote.
  await conn.query('drop database if exists sixty_it')
  await conn.query('create database sixty_it')
  await conn.query('use sixty_it')
  await conn.query('create table orders (id int primary key auto_increment, status varchar(32), email varchar(190))')
  const seed = Array.from({ length: 2000 }, (_, i) => [i % 7 === 0 ? 'open' : 'closed', `u${i}@example.com`])
  await conn.query('insert into orders (status, email) values ?', [seed])
  take()

  await t.test('captures the shape signals from a real result', async () => {
    const [found] = await conn.query('select * from orders where status = ? limit 10', ['open'])
    const [span] = take().filter((s) => s.kind === 'db')
    assert.equal(span.attrs.rows, found.length)
    assert.equal(span.attrs.fields, 3)
    assert.equal(span.name, 'select:orders')
    assert.ok(span.attrs.bytes > 0)
  })

  await t.test('instruments the prepared-statement path exactly once', async () => {
    await conn.execute('select id from orders where id = ?', [5])
    assert.equal(take().filter((s) => s.kind === 'db').length, 1)
  })

  await t.test('never transmits a literal, in either MySQL quoting style', async () => {
    await conn.query(`select * from orders where email = "alice@example.com" and status = 'it\\'s'`)
    const sql = take()[0].attrs.normalizedSql
    assert.doesNotMatch(sql, /alice@example\.com/)
    assert.doesNotMatch(sql, /it/)
  })

  await t.test('a write reports the rows it affected', async () => {
    const [res] = await conn.query('update orders set status = ? where status = ?', ['open', 'open'])
    assert.equal(take()[0].attrs.rows, res.affectedRows)
  })

  /*
   * The join this whole feature rests on. MySQL's digester and our normalizer
   * both produce "the statement without its literals" and agree about nothing
   * cosmetic — a real server settles whether they meet in the middle. MySQL 8.4
   * upper-cases the column name in DIGEST_TEXT, which no fake would have thought
   * to do.
   */
  await t.test('performance_schema digests join to our own statements', async () => {
    resetShared()
    resetDigestStats()
    const run = (text) => conn.query(text).then(([r]) => r)
    const digests = () =>
      run(`select digest_text, count_star, sum_rows_sent, sum_rows_examined,
                  sum_no_index_used, sum_created_tmp_disk_tables
             from performance_schema.events_statements_summary_by_digest
            where digest_text is not null order by sum_timer_wait desc limit 500`)

    const scan = 'select * from orders where status = ?'
    const normalized = normalizeSql(scan, 'mysql')
    rememberStatement(normalized)

    for (let i = 0; i < 5; i++) await conn.query(scan, ['open'])
    const first = await digests()
    const matched = first.find((r) => canonicalize(r.digest_text) === canonicalize(normalized))
    assert.ok(matched, 'a digest MySQL wrote must canonicalize to what we recorded')

    apply(first) // baseline only
    assert.equal(getPlan(normalized), null, 'lifetime counters are not this release')

    for (let i = 0; i < 30; i++) await conn.query(scan, ['open'])
    apply(await digests())

    const plan = getPlan(normalized)
    assert.ok(plan, 'the delta crossed the threshold')
    assert.equal(plan.shape.noIndexUsed, true, 'a scan of an unindexed column')
    assert.ok(plan.shape.examinedPerRow > 1)
    assert.deepEqual(plan.seqScans, ['orders'])
  })

  await t.test('an indexed query is not reported as a missing index', async () => {
    resetShared()
    resetDigestStats()
    const run = (text) => conn.query(text).then(([r]) => r)
    const digests = () =>
      run(`select digest_text, count_star, sum_rows_sent, sum_rows_examined,
                  sum_no_index_used, sum_created_tmp_disk_tables
             from performance_schema.events_statements_summary_by_digest
            where digest_text is not null order by sum_timer_wait desc limit 500`)

    await conn.query('create index idx_status on orders (status)')
    const indexed = 'select id from orders where status = ? limit 5'
    const normalized = normalizeSql(indexed, 'mysql')
    rememberStatement(normalized)

    for (let i = 0; i < 3; i++) await conn.query(indexed, ['open'])
    apply(await digests())
    for (let i = 0; i < 30; i++) await conn.query(indexed, ['open'])
    apply(await digests())

    const plan = getPlan(normalized)
    assert.equal(plan?.shape.noIndexUsed, false)
    assert.deepEqual(plan?.seqScans, [], 'and produces no standing-pattern finding')
  })
})

// ───────────────────────────────────────────────────────────────── MongoDB

const mongoUp = await reachable(hostOf(MONGO_URL), portOf(MONGO_URL) || 27017)
const skipMongo = mongoUp ? false : `no MongoDB on ${MONGO_URL}`

test('mongodb against a real server', { skip: skipMongo }, async (t) => {
  const mongo = await import('mongodb')
  resetMongodbInstrumentation()
  listen()
  assert.equal(instrumentMongodb(mongo, { measureBytes: true }), true)

  const client = new mongo.MongoClient(MONGO_URL)
  await client.connect()
  const db = client.db('sixty_it')
  const orders = db.collection('orders')
  t.after(async () => {
    await db.dropDatabase().catch(() => {})
    await client.close().catch(() => {})
    setSpanSink(() => {})
  })

  // Same reason as the MySQL section: start from an empty collection whatever
  // the last run left behind.
  await db.dropDatabase()
  const docs = Array.from({ length: 250 }, (_, i) => ({
    n: i, status: i % 2 ? 'open' : 'closed', email: `u${i}@example.com`,
  }))
  take()

  await t.test('a write reports what it wrote, once', async () => {
    const res = await orders.insertMany(docs)
    const emitted = take()
    assert.equal(res.insertedCount, 250)
    // insertMany is served by bulkWrite inside the driver.
    assert.equal(emitted.length, 1, 'one application call is one operation')
    assert.equal(emitted[0].name, 'insertMany:orders')
    assert.equal(emitted[0].attrs.rows, 250)
  })

  await t.test('findOne is one operation, not a findOne and a find', async () => {
    await orders.findOne({ n: 1 })
    assert.deepEqual(take().map((s) => s.name), ['findOne:orders'])
  })

  await t.test('countDocuments is one operation and one row', async () => {
    const n = await orders.countDocuments({})
    const emitted = take()
    assert.equal(n, 250)
    assert.deepEqual(emitted.map((s) => s.name), ['countDocuments:orders'])
    assert.equal(emitted[0].attrs.rows, 1, 'the answer is one document, not 250')
  })

  /*
   * The batching signal against the driver's real batching: 250 documents arrive
   * as an initial 101 and one getMore. Round trips track the *size* of a result
   * rather than its length — 30,000 small documents is also 2, while the same
   * 30,000 at 16KB each is about 30.
   */
  await t.test('counts every document, and the round trips it took', async () => {
    const all = await orders.find({}).toArray()
    const [span] = take()
    assert.equal(all.length, 250)
    assert.equal(span.attrs.rows, 250, 'not one per batch')
    assert.ok(span.attrs.roundTrips > 1, `expected several waits, got ${span.attrs.roundTrips}`)
  })

  await t.test('a read inside one batch is a single round trip', async () => {
    await orders.find({}).limit(10).toArray()
    const [span] = take()
    assert.equal(span.attrs.rows, 10)
    assert.equal(span.attrs.roundTrips, 1)
  })

  await t.test('a loop that runs to completion reports', async () => {
    let seen = 0
    for await (const _doc of orders.find({ status: 'open' })) seen += 1
    const [span] = take()
    assert.equal(seen, 125)
    assert.ok(span, 'a drained cursor must not vanish')
    assert.equal(span.attrs.rows, 125)
  })

  await t.test('a loop abandoned early still reports', async () => {
    for await (const _doc of orders.find({})) break
    assert.equal(take().length, 1)
  })

  await t.test('identity carries structure and never data', async () => {
    await orders.find({ email: 'alice@example.com', n: { $gte: 5 } }).toArray()
    const id = take()[0].attrs.normalizedSql
    assert.doesNotMatch(id, /alice@example\.com/)
    assert.doesNotMatch(id, /i0|i1|i2|i3/, 'no ObjectId internals')
    assert.match(id, /n\{\$gte\}/)
  })

  await t.test('a pipeline keeps its stages, in order', async () => {
    await orders
      .aggregate([{ $match: { status: 'open' } }, { $group: { _id: '$status' } }])
      .toArray()
    const id = take()[0].attrs.normalizedSql
    assert.match(id, /\[\$match\{status\}\]\[\$group\{_id\}\]/)
  })

  await t.test('reads are credited to the function that issued them', async () => {
    const parent = startSpan({ kind: KIND.FUNCTION, name: 'orders.list' })
    await storage.run(parent, async () => {
      await orders.find({}).limit(5).toArray()
      await orders.find({}).limit(5).toArray()
    })
    endSpan(parent)
    assert.equal(parent.dbCalls, 2)
    assert.equal(parent.dbRows, 10)
    take()
  })
})

// ─────────────────────────────────────────────────────────────── postgres.js

const pgUp = await reachable(hostOf(PG_URL), portOf(PG_URL) || 5432)
const skipPg = pgUp ? false : `no Postgres on ${PG_URL}`

test('postgres.js against a real server', { skip: skipPg }, async (t) => {
  const postgres = (await import('postgres')).default
  resetPostgresJsInstrumentation()
  resetPlanCache()
  resetShared()
  listen()

  const sql = postgres(PG_URL)
  t.after(async () => {
    await sql.end().catch(() => {})
    setSpanSink(() => {})
  })
  assert.equal(instrumentPostgresJs(sql, { measureBytes: true, capturePlans: true }), true)

  await t.test('the driver’s own catalog lookup is not an operation', async () => {
    // postgres.js reads pg_catalog.pg_type on connect, before the application
    // has asked for anything.
    await sql`select 1 as one`
    assert.equal(take().filter((s) => /pg_type/.test(s.attrs.normalizedSql || '')).length, 0)
  })

  await t.test('captures rows and columns from a real result', async () => {
    const rows = await sql`select id, name from operations limit 5`
    const [span] = take().filter((s) => s.kind === 'db')
    assert.equal(span.attrs.rows, rows.length)
    assert.equal(span.attrs.fields, 2)
  })

  await t.test('an interpolated value never enters the statement', async () => {
    const email = 'alice@example.com'
    await sql`select id from operations where name = ${email}`
    const [span] = take()
    assert.equal(span.attrs.normalizedSql, 'select id from operations where name = ?')
  })

  await t.test('captures a plan without measuring the EXPLAIN', async () => {
    await new Promise((r) => setTimeout(r, 500))
    const plan = getPlan('select id from operations where name = ?')
    assert.ok(plan, 'EXPLAIN (GENERIC_PLAN) should have been captured')
    assert.ok(plan.summary)
    assert.equal(take().length, 0, 'the agent’s own statement is never an operation')
  })
})

// ────────────────────────────────────────────────────────────────── Prisma

/*
 * The adapter whose correct behaviour depends on a major version.
 *
 * Prisma 7 removed engine-managed connections: the client runs its SQL through a
 * driver adapter — `pg` — which this agent already instruments. Measuring in
 * both places reports one query twice, and because both spans are `db` kind the
 * function above them counts two calls and twice the rows: an N+1 finding
 * against code that issued a single call. Prisma 6 has no adapter and its
 * queries run inside a Rust engine no patch can see, where this layer is the
 * only witness.
 *
 * Nothing about that is visible from a fake, and the two spans are not even
 * related — Prisma crosses an async boundary that drops our context, so they
 * arrive unparented. Only a real client settles it.
 *
 * Needs `pnpm test:prisma` to generate the client; skipped when absent.
 */
let prismaFixture = null
try {
  prismaFixture = {
    PrismaClient: (await import('./fixtures/prisma-client/client.js')).PrismaClient,
    PrismaPg: (await import('@prisma/adapter-pg')).PrismaPg,
  }
} catch {
  prismaFixture = null
}

const skipPrisma = !pgUp
  ? `no Postgres on ${PG_URL}`
  : prismaFixture
    ? false
    : 'no generated Prisma client — run `pnpm test:prisma`'

test('prisma against a real client', { skip: skipPrisma }, async (t) => {
  const { instrumentPrisma } = await import('../src/instrument/prisma.js')
  const { instrumentPg, resetPgInstrumentation } = await import('../src/instrument/pg.js')
  const pg = (await import('pg')).default

  resetShared()
  resetPgInstrumentation()
  listen()
  assert.equal(instrumentPg(pg, { capturePlans: false }), true)

  const raw = new prismaFixture.PrismaClient({
    adapter: new prismaFixture.PrismaPg({ connectionString: PG_URL }),
  })
  const prisma = instrumentPrisma(raw, { measureBytes: true })
  t.after(async () => {
    await raw.$disconnect().catch(() => {})
    setSpanSink(() => {})
  })

  await prisma.sixtyItOrder.deleteMany({})
  await prisma.sixtyItOrder.createMany({
    data: [
      { status: 'open', email: 'a@example.com', total: 10 },
      { status: 'closed', email: 'b@example.com', total: 20 },
      { status: 'open', email: 'c@example.com', total: 30 },
    ],
  })
  take()

  await t.test('one operation produces one span, not one per layer', async () => {
    const found = await prisma.sixtyItOrder.findMany({ where: { status: 'open' } })
    const emitted = take()
    assert.equal(found.length, 2, 'the caller still gets its result')
    assert.equal(emitted.length, 1, 'the SQL layer owns it; the extension stays quiet')
    assert.match(emitted[0].name, /^select:sixty_it_orders$/)
    assert.equal(emitted[0].attrs.rows, 2)
  })

  await t.test('the surviving span carries the real statement', async () => {
    await prisma.sixtyItOrder.findFirst({ where: { email: 'a@example.com' } })
    const [span] = take()
    // Which is the point of preferring it: a plan is capturable from this and an
    // index is nameable, where `findFirst` and an argument shape are not.
    assert.match(span.attrs.normalizedSql, /from "public"\."sixty_it_orders"/i)
    assert.doesNotMatch(span.attrs.normalizedSql, /a@example\.com/, 'and no value in it')
  })

  await t.test('a count is one operation and one row', async () => {
    const n = await prisma.sixtyItOrder.count()
    const emitted = take()
    assert.equal(n, 3)
    assert.equal(emitted.length, 1)
    assert.equal(emitted[0].attrs.rows, 1)
  })

  await t.test('queries reach the function that issued them', async () => {
    const parent = startSpan({ kind: KIND.FUNCTION, name: 'orders.list' })
    await storage.run(parent, async () => {
      await prisma.sixtyItOrder.findMany({ where: { status: 'open' } })
      await prisma.sixtyItOrder.count()
    })
    endSpan(parent)
    // Two calls, not four: this is the number the N+1 signal is built on.
    assert.equal(parent.dbCalls, 2)
    take()
  })

  await t.test('a failing query surfaces Prisma\'s own error', async () => {
    await assert.rejects(() => prisma.$queryRawUnsafe('select * from does_not_exist'), (err) => {
      assert.match(err.constructor.name, /Prisma/)
      return true
    })
    assert.ok(take().length >= 1, 'and the failure was still measured')
  })
})
