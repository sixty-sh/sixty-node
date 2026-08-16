/**
 * Attribution has to survive a busy connection pool.
 *
 * "This function issued this query" is the product, and it rests on
 * AsyncLocalStorage still knowing which function is running when the query
 * starts. Both node-postgres and mysql2 serve a saturated pool by queueing the
 * caller's callback and running it later — from the async context of whichever
 * *other* request happened to release a connection. The queued callback carries
 * no context of its own, so the query lands on a stranger's span or on none.
 *
 * What makes it worth a test rather than a comment is when it happens. An idle
 * pool never queues, so every test, demo and development run looks perfect; the
 * failure appears only once connections are contended, which is exactly when
 * queries are slow and somebody is reading the feed. Against real servers the
 * attribution rate was 15% (Postgres) and 8% (MySQL) at concurrency 50 before
 * the fix, and 100% after.
 *
 * The fakes below reproduce only the part that matters: a pool that defers its
 * callback and then invokes it from an unrelated async context.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import { instrumentPg, resetPgInstrumentation } from '../src/instrument/pg.js'
import { instrumentMysql2, resetMysql2Instrumentation } from '../src/instrument/mysql2.js'
import { setSpanSink, storage, startSpan, endSpan, KIND } from '../src/tracer.js'

/** Runs `fn` in a context that is definitely not the caller's. */
const elsewhere = (fn) => {
  const foreign = new AsyncLocalStorage()
  return foreign.run({ someoneElse: true }, () => storage.run(undefined, fn))
}

test('pg: a query queued behind a busy pool is still credited to its caller', async () => {
  resetPgInstrumentation()
  const spans = []
  setSpanSink((s) => spans.push(s))

  const waiting = []
  class Client {
    async query() { return { rowCount: 7, rows: [{ a: 1 }], fields: [{}] } }
  }
  class Pool {
    // Exactly the shape of the problem: the callback is stored, and later called
    // by whoever releases a connection.
    connect(cb) { waiting.push(cb) }
    query(text, cb) {
      this.connect((err, client) => client.query(text).then((r) => cb(null, r)))
    }
  }
  assert.equal(instrumentPg({ Client, Pool }, { capturePlans: false }), true)

  const parent = startSpan({ kind: KIND.FUNCTION, name: 'orders.getUserOrders' })
  const done = new Promise((resolve) => {
    storage.run(parent, () => {
      new Pool().query('select 1 from orders', () => resolve())
    })
  })

  // Another request finishes and hands its connection over.
  await elsewhere(async () => {
    waiting.shift()(null, new Client())
  })
  await done
  endSpan(parent)

  assert.equal(parent.dbCalls, 1, 'the query must be credited to the function that issued it')
  assert.equal(parent.dbRows, 7, 'and so must its rows')
  setSpanSink(() => {})
})

test('mysql2: a query queued behind a busy pool is still credited to its caller', async () => {
  resetMysql2Instrumentation()
  const spans = []
  setSpanSink((s) => spans.push(s))

  const waiting = []
  class Connection {
    query(sql, values, callback) {
      const cb = typeof values === 'function' ? values : callback
      queueMicrotask(() => cb(null, [{ a: 1 }, { a: 2 }], [{}]))
    }
    execute(...a) { return this.query(...a) }
  }
  class Pool {
    getConnection(cb) { waiting.push(cb) }
    query(sql, cb) {
      this.getConnection((err, conn) => conn.query(sql, cb))
    }
  }
  assert.equal(instrumentMysql2({ Connection, Pool }, { digestStats: false }), true)

  const parent = startSpan({ kind: KIND.FUNCTION, name: 'orders.getUserOrders' })
  const done = new Promise((resolve) => {
    storage.run(parent, () => {
      new Pool().query('select 1 from orders', () => resolve())
    })
  })

  await elsewhere(async () => {
    waiting.shift()(null, new Connection())
  })
  await done
  endSpan(parent)

  assert.equal(parent.dbCalls, 1)
  assert.equal(parent.dbRows, 2)
  setSpanSink(() => {})
})

test('a pool with no callback form is left alone', () => {
  // The promise form needs nothing: `await pool.connect()` resumes in the
  // awaiting function's own context, which is already correct.
  resetPgInstrumentation()
  let calledWith = 'nothing'
  class Pool {
    connect(cb) { calledWith = typeof cb; return Promise.resolve({}) }
  }
  class Client { async query() { return { rowCount: 0, rows: [] } } }
  instrumentPg({ Client, Pool }, {})

  new Pool().connect()
  assert.equal(calledWith, 'undefined', 'nothing is injected into the promise path')
})
