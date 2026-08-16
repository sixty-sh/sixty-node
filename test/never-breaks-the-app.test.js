/**
 * The agent may lose a measurement. It may never break the application.
 *
 * Every other test here asks whether a signal was captured correctly. These ask
 * the opposite question — when the agent itself is broken, does the application
 * still work? — because that is the failure that costs a customer rather than a
 * finding, and it is the one nobody notices until it is in production.
 *
 * Three ways the world goes wrong, one expectation each time: the caller gets
 * exactly the result or the error it would have got with no agent installed.
 *
 *   1. the sink throws            — the aggregator, or whatever else is installed
 *   2. the database is down       — every call fails, endlessly
 *   3. the collector is down      — nothing can be reported anywhere
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { instrumentPg, resetPgInstrumentation } from '../src/instrument/pg.js'
import { instrumentMysql2, resetMysql2Instrumentation } from '../src/instrument/mysql2.js'
import {
  instrumentPostgresJs,
  resetPostgresJsInstrumentation,
} from '../src/instrument/postgres-js.js'
import { instrumentPrisma } from '../src/instrument/prisma.js'
import { instrumentMongodb, resetMongodbInstrumentation } from '../src/instrument/mongodb.js'
import { resetPlanCache } from '../src/instrument/explain.js'
import { setSpanSink } from '../src/tracer.js'
import { Exporter } from '@sixty-sh/core/exporter'

/** A sink that fails the way a broken aggregator would: on every span. */
const hostileSink = () => setSpanSink(() => { throw new Error('sink is broken') })

const down = () => new Error('ECONNREFUSED 127.0.0.1:5432')

function resetAll() {
  resetPgInstrumentation()
  resetMysql2Instrumentation()
  resetPostgresJsInstrumentation()
  resetMongodbInstrumentation()
  resetPlanCache()
}

// ---------------------------------------------------------------- pg

test('pg: a throwing sink cannot fail a query', async () => {
  resetAll()
  hostileSink()
  class Client {
    async query() { return { rowCount: 2, rows: [{ a: 1 }, { a: 2 }], fields: [{}] } }
  }
  instrumentPg({ Client }, { measureBytes: true, capturePlans: false })

  const res = await new Client().query('select * from orders where id = $1', [1])
  assert.equal(res.rowCount, 2, 'the caller must get its result even when the agent is broken')
  setSpanSink(() => {})
})

test('pg: a database that is down surfaces its own error, unchanged', async () => {
  resetAll()
  hostileSink()
  const err = down()
  class Client {
    async query() { throw err }
  }
  instrumentPg({ Client }, { capturePlans: false })

  await assert.rejects(
    () => new Client().query('select 1'),
    (thrown) => {
      // The application's error handling keys off this. Wrapping or replacing it
      // would break retry logic that has nothing to do with us.
      assert.equal(thrown, err, 'the error object itself must be the one the driver threw')
      return true
    }
  )
  setSpanSink(() => {})
})

// ---------------------------------------------------------------- mysql2

test('mysql2: a throwing sink cannot fail a query', async () => {
  resetAll()
  hostileSink()
  class Connection {
    query(config, values, callback) {
      const cb = typeof values === 'function' ? values : callback
      queueMicrotask(() => cb(null, [{ a: 1 }], [{}]))
    }
    execute(...a) { return this.query(...a) }
  }
  instrumentMysql2({ Connection }, { measureBytes: true })

  const rows = await new Promise((res, rej) =>
    new Connection().query('select * from orders', [], (e, r) => (e ? rej(e) : res(r)))
  )
  assert.equal(rows.length, 1)
  setSpanSink(() => {})
})

test('mysql2: a database that is down surfaces its own error, unchanged', async () => {
  resetAll()
  hostileSink()
  const err = down()
  class Connection {
    query(config, values, callback) {
      const cb = typeof values === 'function' ? values : callback
      queueMicrotask(() => cb(err))
    }
    execute(...a) { return this.query(...a) }
  }
  instrumentMysql2({ Connection }, {})

  await assert.rejects(
    () =>
      new Promise((res, rej) =>
        new Connection().query('select 1', [], (e, r) => (e ? rej(e) : res(r)))
      ),
    (thrown) => thrown === err
  )
  setSpanSink(() => {})
})

// ---------------------------------------------------------------- postgres.js

function hostilePostgresJs({ throws = null } = {}) {
  class Query extends Promise {
    static get [Symbol.species]() { return Promise }
    constructor(strings, args) {
      let resolve, reject
      super((a, b) => { resolve = a; reject = b })
      this.strings = strings
      this.args = args
      this.tagged = Array.isArray(strings.raw)
      this.executed = false
      this.resolve = (x) => resolve(x)
      this.reject = (e) => reject(e)
    }
    async handle() {
      if (this.executed) return
      this.executed = true
      await 1
      throws ? this.reject(throws) : this.resolve(Object.assign([{ a: 1 }], { count: 1 }))
    }
    then(...a) { this.handle(); return super.then(...a) }
  }
  const sql = (strings, ...args) => new Query(strings, args)
  sql.unsafe = (text, args = []) => new Query([text], args)
  return sql
}

test('postgres.js: a throwing sink cannot fail a query', async () => {
  resetAll()
  hostileSink()
  const sql = hostilePostgresJs()
  instrumentPostgresJs(sql, { measureBytes: true, capturePlans: false })

  const rows = await sql`select * from orders where id = ${1}`
  assert.equal(rows.length, 1)
  setSpanSink(() => {})
})

test('postgres.js: a database that is down surfaces its own error, unchanged', async () => {
  resetAll()
  hostileSink()
  const err = down()
  const sql = hostilePostgresJs({ throws: err })
  instrumentPostgresJs(sql, { capturePlans: false })

  await assert.rejects(() => sql`select 1`, (thrown) => thrown === err)
  setSpanSink(() => {})
})

test('postgres.js: an EXPLAIN that fails is not the caller’s problem', async () => {
  resetAll()
  setSpanSink(() => {})
  // Plan capture runs against a database that refuses it — the case on every
  // Postgres older than 16, and on every database that has just gone down.
  const sql = hostilePostgresJs()
  sql.unsafe = () => { throw down() }
  instrumentPostgresJs(sql, { capturePlans: true })

  const rows = await sql`select * from orders where id = ${1}`
  assert.equal(rows.length, 1, 'the query succeeded; the plan is a bonus and never a cost')
  await new Promise((r) => setImmediate(r))
})

// ---------------------------------------------------------------- prisma

test('prisma: a throwing sink cannot fail an operation', async () => {
  resetAll()
  hostileSink()
  const client = {
    $extends: ({ query }) => ({
      user: {
        findMany: (args) =>
          query.$allOperations({
            model: 'User',
            operation: 'findMany',
            args,
            query: async () => [{ id: 1 }],
          }),
      },
    }),
  }
  const prisma = instrumentPrisma(client, { measureBytes: true })

  const out = await prisma.user.findMany({ where: { status: 'a' } })
  assert.equal(out.length, 1)
  setSpanSink(() => {})
})

test('prisma: a database that is down surfaces its own error, unchanged', async () => {
  resetAll()
  hostileSink()
  const err = down()
  const client = {
    $extends: ({ query }) => ({
      user: {
        findMany: (args) =>
          query.$allOperations({
            model: 'User',
            operation: 'findMany',
            args,
            query: async () => { throw err },
          }),
      },
    }),
  }
  const prisma = instrumentPrisma(client, {})

  await assert.rejects(() => prisma.user.findMany({ where: { a: 1 } }), (thrown) => thrown === err)
  setSpanSink(() => {})
})

// ---------------------------------------------------------------- mongodb

function hostileMongo({ throws = null } = {}) {
  class Collection {
    constructor() { this.collectionName = 'orders' }
    async findOne() { if (throws) throw throws; return { _id: 1 } }
    find() {
      if (throws) throw throws
      let sent = false
      return {
        async toArray() { return [{ _id: 1 }] },
        async next() { if (sent) return null; sent = true; return { _id: 1 } },
        async close() {},
      }
    }
  }
  return { Collection }
}

test('mongodb: a throwing sink cannot fail an operation', async () => {
  resetAll()
  hostileSink()
  const mongo = hostileMongo()
  instrumentMongodb(mongo, { measureBytes: true })

  const doc = await new mongo.Collection().findOne({ a: 1 })
  assert.deepEqual(doc, { _id: 1 })

  const docs = await new mongo.Collection().find({ a: 1 }).toArray()
  assert.equal(docs.length, 1, 'the cursor must still deliver its documents')
  setSpanSink(() => {})
})

test('mongodb: a database that is down surfaces its own error, unchanged', async () => {
  resetAll()
  hostileSink()
  const err = down()
  const mongo = hostileMongo({ throws: err })
  instrumentMongodb(mongo, {})

  await assert.rejects(() => new mongo.Collection().findOne({ a: 1 }), (thrown) => thrown === err)
  // `find` throws synchronously rather than returning a cursor, which is a
  // different path out of the adapter and has to behave the same way.
  assert.throws(() => new mongo.Collection().find({ a: 1 }), (thrown) => thrown === err)
  setSpanSink(() => {})
})

// ---------------------------------------------------------------- collector

test('a collector that is unreachable never rejects and never throws', async () => {
  const warnings = []
  const exporter = new Exporter({
    apiKey: 'k',
    endpoint: 'http://127.0.0.1:1',
    service: 's',
    onWarn: (m) => warnings.push(m),
    // The transport itself is what would be down; simulate the refusal.
    transport: () => Promise.reject(down()),
  })

  // Nothing here may reject: the flush loop is fire-and-forget inside somebody's
  // process, and an unhandled rejection from an observability agent can take a
  // Node process down outright.
  await exporter.flush({ operations: [{ name: 'x', kind: 'db', count: 1 }] })
  await exporter.flush({ operations: [{ name: 'x', kind: 'db', count: 1 }] })

  assert.ok(warnings.length >= 1, 'the operator should be told once')
  assert.ok(
    warnings.length < 2 || warnings.every((w) => /unreachable|rejected/.test(w)),
    'and told about this, not something else'
  )
})
