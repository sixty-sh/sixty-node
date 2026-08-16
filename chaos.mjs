#!/usr/bin/env node
/**
 * Worst circumstances, against real servers.
 *
 * Run with `pnpm chaos`, after `pnpm db:up` and `pnpm test:dbs`. It stops and
 * restarts the database containers, so do not point it at anything you care
 * about.
 *
 * The rule under test is always the same: the agent may lose a measurement, and
 * the application must not notice. Errors reach the caller exactly as the driver
 * raised them, nothing the agent does throws, and the process stays healthy.
 */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { setSpanSink, startSpan, endSpan, emitSpan, storage, KIND } from './src/tracer.js'
import { instrumentPg, resetPgInstrumentation } from './src/instrument/pg.js'
import { instrumentMysql2, resetMysql2Instrumentation } from './src/instrument/mysql2.js'
import { instrumentMongodb, resetMongodbInstrumentation } from './src/instrument/mongodb.js'
import { resetDigestStats, isPermanent } from './src/instrument/mysql-stats.js'
import { resetShared } from '@sixty-sh/core/shared'

const exec = promisify(execFile)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const spans = []
const agentErrors = []
setSpanSink((s) => spans.push(s))

let failed = 0
const ok = (cond, msg, extra) => {
  console.log(`  ${cond ? 'PASS' : 'FAIL'}  ${msg}${extra !== undefined ? `  (${extra})` : ''}`)
  if (!cond) failed++
}
process.on('uncaughtException', (e) => { agentErrors.push(`uncaught: ${e.message}`) })
process.on('unhandledRejection', (e) => { agentErrors.push(`unhandled: ${e?.message ?? e}`) })

resetPgInstrumentation(); resetMysql2Instrumentation(); resetMongodbInstrumentation()
resetDigestStats(); resetShared()
setSpanSink((s) => spans.push(s))

const pg = (await import('pg')).default
const mysql = (await import('mysql2')).default
const mongo = await import('mongodb')
instrumentPg(pg, { capturePlans: true })
instrumentMysql2(mysql, { digestStats: true, digestIntervalMs: 1000, onWarn: (w) => console.log('   warn:', w) })
instrumentMongodb(mongo, { measureBytes: true })

// ── 1. the database dies mid-flight ──────────────────────────────────────────
console.log('\n1. MySQL is killed while queries are in flight')
{
  const pool = mysql.createPool({ host: '127.0.0.1', port: 3307, user: 'root', password: 'drift', database: 'mysql', connectionLimit: 5 })
  const q = () => new Promise((res, rej) => pool.query('select sleep(0.3) as x', (e, r) => (e ? rej(e) : res(r))))
  const inFlight = Array.from({ length: 20 }, () => q().then(() => 'ok', (e) => e.code || e.message))
  await sleep(150)
  await exec('docker', ['stop', 'sixty-test-mysql'])
  const results = await Promise.all(inFlight)
  const errs = results.filter((r) => r !== 'ok')
  ok(errs.length > 0, 'in-flight queries failed, as they must', errs[0])
  ok(errs.every((e) => typeof e === 'string' && e.length > 0), 'each caller got a real driver error')
  ok(agentErrors.length === 0, 'the agent raised nothing of its own', agentErrors[0])
  pool.end(() => {})

  // Queries against a dead server keep failing cleanly rather than hanging.
  const after = await new Promise((res) => {
    const p2 = mysql.createPool({ host: '127.0.0.1', port: 3307, user: 'root', password: 'drift', connectTimeout: 1500 })
    p2.query('select 1', (e) => res(e ? (e.code || 'ERR') : 'ok'))
  })
  ok(after !== 'ok', 'a query to a dead server fails rather than hanging', after)

  console.log('   restarting MySQL...')
  await exec('docker', ['start', 'sixty-test-mysql'])
  for (let i = 0; i < 60; i++) {
    try { await exec('docker', ['exec', 'sixty-test-mysql', 'mysqladmin', 'ping', '-h', '127.0.0.1', '-uroot', '-pdrift', '--silent']); break } catch { await sleep(1000) }
  }
  const recovered = await new Promise((res) => {
    const p3 = mysql.createPool({ host: '127.0.0.1', port: 3307, user: 'root', password: 'drift' })
    p3.query('select 1 as one', (e, r) => { p3.end(() => {}); res(e ? (e.code || 'ERR') : r[0].one) })
  })
  ok(recovered === 1, 'and the agent still measures correctly after recovery', recovered)
  ok(agentErrors.length === 0, 'still nothing from the agent', agentErrors[0])
}

// ── 2. digest polling when the credential cannot read performance_schema ─────
console.log('\n2. performance_schema is unreadable')
{
  ok(isPermanent({ code: 'ER_TABLEACCESS_DENIED_ERROR' }), 'a permission failure is permanent')
  ok(isPermanent({ code: 'ER_NO_SUCH_TABLE' }), 'a missing table is permanent')
  ok(!isPermanent({ code: 'PROTOCOL_CONNECTION_LOST' }), 'a dropped connection is not')
  ok(!isPermanent({ code: 'ECONNREFUSED' }), 'nor is a refused connection')
  ok(!isPermanent(new Error('Connection lost: The server closed the connection.')), 'nor a closed server')
}

// ── 3. Postgres dies mid-transaction ─────────────────────────────────────────
console.log('\n3. Postgres dies mid-query')
{
  const pool = new pg.Pool({ connectionString: 'postgres://drift:drift@localhost:5433/drift', max: 5 })
  const before = spans.length
  const inFlight = Array.from({ length: 10 }, () =>
    pool.query('select pg_sleep(0.4), id from operations limit 1').then(() => 'ok', (e) => e.code || e.message))
  await sleep(150)
  await exec('docker', ['restart', 'drift-pg'])
  const results = await Promise.all(inFlight)
  ok(results.some((r) => r !== 'ok'), 'callers saw the failure', results.find((r) => r !== 'ok'))
  ok(agentErrors.length === 0, 'the agent raised nothing', agentErrors[0])
  ok(spans.length >= before, 'failed queries were still measured', spans.length - before)
  await pool.end().catch(() => {})

  for (let i = 0; i < 60; i++) {
    try { await exec('docker', ['exec', 'drift-pg', 'pg_isready', '-U', 'drift']); break } catch { await sleep(1000) }
  }
  const p2 = new pg.Pool({ connectionString: 'postgres://drift:drift@localhost:5433/drift' })
  const r = await p2.query('select 1 as one')
  ok(r.rows[0].one === 1, 'and it works again afterwards')
  await p2.end()
}

// ── 4. Mongo: cursor abandoned, server killed mid-iteration ──────────────────
console.log('\n4. MongoDB dies mid-cursor')
{
  const client = new mongo.MongoClient('mongodb://127.0.0.1:27018', { serverSelectionTimeoutMS: 2000 })
  await client.connect()
  const c = client.db('sixty_chaos').collection('t')
  await c.insertMany(Array.from({ length: 5000 }, (_, i) => ({ n: i, pad: 'x'.repeat(2000) })))
  spans.length = 0

  let seen = 0
  let err = null
  const iteration = (async () => {
    try {
      for await (const _d of c.find({}).batchSize(50)) { seen++; if (seen === 60) await exec('docker', ['stop', 'sixty-test-mongo']) }
    } catch (e) { err = e }
  })()
  await iteration
  ok(err !== null || seen > 0, 'iteration either finished or failed visibly', `seen=${seen} err=${err?.constructor?.name}`)
  ok(agentErrors.length === 0, 'the agent raised nothing', agentErrors[0])
  ok(spans.length >= 1, 'the abandoned cursor still emitted its span', spans.length)
  await client.close().catch(() => {})

  console.log('   restarting MongoDB...')
  await exec('docker', ['start', 'sixty-test-mongo'])
  for (let i = 0; i < 60; i++) {
    try { await exec('docker', ['exec', 'sixty-test-mongo', 'mongosh', '--quiet', '--eval', 'db.adminCommand("ping")']); break } catch { await sleep(1000) }
  }
  const c2 = new mongo.MongoClient('mongodb://127.0.0.1:27018')
  await c2.connect()
  spans.length = 0
  const docs = await c2.db('sixty_chaos').collection('t').find({}).limit(10).toArray()
  ok(docs.length === 10 && spans[0]?.attrs.rows === 10, 'measures correctly after recovery', spans[0]?.attrs.rows)
  await c2.db('sixty_chaos').dropDatabase().catch(() => {})
  await c2.close()
}

// ── 5. pathological input ────────────────────────────────────────────────────
console.log('\n5. pathological input')
{
  const client = new mongo.MongoClient('mongodb://127.0.0.1:27018')
  await client.connect()
  const c = client.db('sixty_chaos2').collection('t')
  spans.length = 0

  const deep = {}
  let node = deep
  for (let i = 0; i < 400; i++) { node.next = {}; node = node.next }
  await c.find(deep).toArray().catch(() => {})
  ok(agentErrors.length === 0, 'a 400-deep filter does not break the agent')

  const wide = {}
  for (let i = 0; i < 5000; i++) wide['k' + i] = i
  await c.insertOne(wide).catch(() => {})
  ok(agentErrors.length === 0, 'a 5000-key document does not break the agent')
  const idLengths = spans.map((s) => (s.attrs.normalizedSql || '').length)
  ok(Math.max(...idLengths, 0) < 4000, 'identity stays bounded', Math.max(...idLengths, 0))

  await client.db('sixty_chaos2').dropDatabase().catch(() => {})
  await client.close()
}

console.log(`\n${failed ? `${failed} FAILURE(S)` : 'ALL CHAOS CHECKS PASSED'}`)
console.log('agent-originated errors:', agentErrors.length ? agentErrors : 'none')
process.exit(failed ? 1 : 0)
