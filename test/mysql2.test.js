import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { instrumentMysql2, resetMysql2Instrumentation } from '../src/instrument/mysql2.js'
import { setSpanSink, storage, startSpan, endSpan, KIND } from '../src/tracer.js'

/**
 * A stand-in for the application's own `mysql2`, shaped like the real one:
 * a Connection whose `query`/`execute` take a callback of (err, rows, fields).
 */
function fakeMysql({ rows = null, fields = [{}, {}], throws = null, ok = null } = {}) {
  const respond = (config, values, callback) => {
    const cb = typeof values === 'function' ? values : callback
    const result =
      ok || rows || Array.from({ length: 3 }, (_, i) => ({ id: i, email: `u${i}@example.com` }))
    if (!cb) return new EventEmitter()
    queueMicrotask(() => (throws ? cb(throws, null, null) : cb(null, result, fields)))
    return {}
  }
  // `execute` does not delegate to `query` — the real driver dispatches the
  // prepared-statement command independently, and a fake that delegates would
  // test a driver nobody ships.
  class Connection {
    query(config, values, callback) { return respond(config, values, callback) }
    execute(config, values, callback) { return respond(config, values, callback) }
  }
  return { Connection }
}

function collect() {
  const spans = []
  setSpanSink((s) => spans.push(s))
  return spans
}

const promised = (conn, sql, args) =>
  new Promise((resolve, reject) =>
    conn.query(sql, args, (err, rows, fields) => (err ? reject(err) : resolve({ rows, fields })))
  )

test('instruments a supplied mysql2 module and captures row counts', async () => {
  resetMysql2Instrumentation()
  const spans = collect()
  const mysql = fakeMysql()

  assert.equal(instrumentMysql2(mysql, { measureBytes: true }), true)
  const { rows } = await promised(new mysql.Connection(), 'select * from orders where id = ?', [1])

  assert.equal(rows.length, 3, 'the caller must still get its real result')
  assert.equal(spans.length, 1)
  assert.equal(spans[0].kind, 'db')
  assert.equal(spans[0].attrs.rows, 3, 'row count is the signal; it must be captured')
  assert.equal(spans[0].attrs.fields, 2)
  assert.ok(spans[0].attrs.bytes > 0, 'payload size should be estimated')
  assert.equal(spans[0].name, 'select:orders')
  setSpanSink(() => {})
})

test('execute is instrumented, not just query', async () => {
  // The prepared-statement path is what ORMs on mysql2 actually call; missing it
  // would report a fraction of the traffic as if it were all of it.
  resetMysql2Instrumentation()
  const spans = collect()
  const mysql = fakeMysql()
  instrumentMysql2(mysql, {})

  const conn = new mysql.Connection()
  await new Promise((res, rej) =>
    conn.execute('select id from users where id = ?', [7], (e, r) => (e ? rej(e) : res(r)))
  )

  assert.equal(spans.length, 1)
  assert.equal(spans[0].name, 'select:users')
  setSpanSink(() => {})
})

test('never transmits literals from the query text', async () => {
  resetMysql2Instrumentation()
  const spans = collect()
  const mysql = fakeMysql()
  instrumentMysql2(mysql, {})

  // Both MySQL quoting styles, and a backslash escape, in one statement.
  await promised(
    new mysql.Connection(),
    'select * from users where email = "alice@example.com" and note = \'it\\\'s 123-45-6789\''
  )

  const sql = spans[0].attrs.normalizedSql
  assert.doesNotMatch(sql, /alice@example\.com/, 'PII must not survive normalization')
  assert.doesNotMatch(sql, /123-45-6789/)
  assert.match(sql, /select \* from users where email = \? and note = \?/)
  setSpanSink(() => {})
})

test('a write reports affected rows, matching what pg puts in the same field', async () => {
  resetMysql2Instrumentation()
  const spans = collect()
  const mysql = fakeMysql({ ok: { affectedRows: 12, insertId: 3 } })
  instrumentMysql2(mysql, {})

  await promised(new mysql.Connection(), 'update orders set paid = ? where id = ?', [true, 1])

  assert.equal(spans[0].attrs.rows, 12)
  assert.equal(spans[0].name, 'update:orders')
  setSpanSink(() => {})
})

test('multiple result sets are summed, not counted as result sets', async () => {
  resetMysql2Instrumentation()
  const spans = collect()
  const mysql = fakeMysql({ rows: [[{ a: 1 }, { a: 2 }], [{ b: 1 }]] })
  instrumentMysql2(mysql, {})

  await promised(new mysql.Connection(), 'select 1 from a; select 2 from b')

  assert.equal(spans[0].attrs.rows, 3, 'three rows across two result sets, not two')
  setSpanSink(() => {})
})

test('credits queries to the enclosing function span', async () => {
  resetMysql2Instrumentation()
  const spans = collect()
  const mysql = fakeMysql({ rows: Array.from({ length: 30 }, (_, i) => ({ i })) })
  instrumentMysql2(mysql, {})

  const parent = startSpan({ kind: KIND.FUNCTION, name: 'orders.getUserOrders' })
  await storage.run(parent, async () => {
    const conn = new mysql.Connection()
    await promised(conn, 'select 1 from orders')
    await promised(conn, 'select 1 from order_items')
  })
  endSpan(parent)

  // N+1 detection is a count of db spans credited to the function above them.
  assert.equal(parent.dbCalls, 2, 'both queries must be credited to the parent')
  assert.equal(parent.dbRows, 60, 'rows must aggregate onto the parent')
  setSpanSink(() => {})
})

test('a failing query still ends its span', async () => {
  resetMysql2Instrumentation()
  const spans = collect()
  const boom = new Error("Table 'app.nope' doesn't exist")
  const mysql = fakeMysql({ throws: boom })
  instrumentMysql2(mysql, {})

  await assert.rejects(() => promised(new mysql.Connection(), 'select 1 from nope'), /doesn't exist/)
  assert.equal(spans.length, 1, 'a failed query must still be measured')
  /*
   * Recorded through the redactor, which does not keep a *qualified* name in
   * quotes: its rule is "looks like a program identifier", and a dotted string
   * is as likely to be a filename or a hostname as a table. Widening it to allow
   * dots to save this message would also let `invoice-alice.pdf` through, which
   * is the trade the redactor exists to refuse.
   *
   * Nothing is lost that the finding needs. Which table this is, is the
   * operation itself — the normalized statement on the span beside this one.
   */
  assert.equal(spans[0].error.message, "Table '<value>' doesn't exist")
  setSpanSink(() => {})
})

test('a streamed query counts the rows it emits', async () => {
  resetMysql2Instrumentation()
  const spans = collect()
  const emitter = new EventEmitter()
  class Connection {
    query() { return emitter }
  }
  instrumentMysql2({ Connection }, {})

  new Connection().query('select * from big_table')
  emitter.emit('fields', [{}, {}, {}])
  emitter.emit('result', {})
  emitter.emit('result', {})
  emitter.emit('end')

  assert.equal(spans.length, 1)
  assert.equal(spans[0].attrs.rows, 2, 'streamed rows are never handed over as an array')
  assert.equal(spans[0].attrs.fields, 3)
  setSpanSink(() => {})
})

/*
 * The guard, tested against the driver we hope never ships.
 *
 * If a future mysql2 routed `execute` through `query`, both patches would fire
 * for one statement. Double-counting is silent and it manufactures N+1 findings
 * that are not there, so the adapter must survive it.
 */
test('a driver that routes execute through query still counts one span', async () => {
  resetMysql2Instrumentation()
  const spans = collect()
  class Connection {
    query(config, values, callback) {
      const cb = typeof values === 'function' ? values : callback
      queueMicrotask(() => cb(null, [{ a: 1 }], [{}]))
      return {}
    }
    execute(config, values, callback) {
      return this.query(config, values, callback) // the delegation we guard against
    }
  }
  instrumentMysql2({ Connection }, {})

  const conn = new Connection()
  await new Promise((res, rej) =>
    conn.execute('select id from users where id = ?', [7], (e, r) => (e ? rej(e) : res(r)))
  )

  assert.equal(spans.length, 1, 'one statement is one span, however the driver dispatches it')
  setSpanSink(() => {})
})

test('rejects a handle that is not the module', () => {
  resetMysql2Instrumentation()
  // Passing a connection instead of the module is the obvious mistake; it must
  // not look like success.
  assert.equal(instrumentMysql2({ Connection: {} }, {}), false)
  assert.equal(instrumentMysql2(null, {}), false)
})

/*
 * Against the real driver, not our idea of it.
 *
 * The fake above encodes an assumption about mysql2's shape, and an assumption
 * is exactly what silently stops being true on a major version. This asserts the
 * two prototype methods we patch exist and that patching takes — without opening
 * a connection, so it needs no server.
 */
test('the real mysql2 has the surface this adapter patches', async () => {
  resetMysql2Instrumentation()
  const mysql = (await import('mysql2')).default

  assert.equal(typeof mysql.Connection?.prototype?.query, 'function')
  assert.equal(typeof mysql.Connection.prototype.execute, 'function')
  // Pool and PoolConnection must route through Connection, or patching one
  // place would silently miss pooled traffic — which is most traffic.
  assert.equal(Object.getPrototypeOf(mysql.PoolConnection.prototype).constructor.name, 'Connection')

  const before = mysql.Connection.prototype.query
  assert.equal(instrumentMysql2(mysql, {}), true)
  assert.notEqual(mysql.Connection.prototype.query, before, 'the patch must have taken')
  assert.notEqual(mysql.Connection.prototype.execute, before)
})
