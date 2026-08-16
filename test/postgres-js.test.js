import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  instrumentPostgresJs,
  resetPostgresJsInstrumentation,
} from '../src/instrument/postgres-js.js'
import { setSpanSink, storage, startSpan, endSpan, KIND } from '../src/tracer.js'
import { resetPlanCache } from '../src/instrument/explain.js'

/**
 * A stand-in shaped like postgres.js: a tagged template function producing a
 * lazy Query that only runs when something asks for the result, with `handle`
 * as the single entry point.
 */
function fakePostgresJs({ result = null, throws = null, onExplain = null } = {}) {
  const issued = []

  /*
   * Faithful on the three points that matter: it extends Promise, it declares
   * the same `Symbol.species` escape hatch the real one does, and the driver
   * delivers the outcome by calling the instance's own `resolve`/`reject`.
   *
   * The constructor guard is the assertion that the adapter never builds one of
   * these: without the species declaration a promise executor would arrive here
   * as `strings`, and the real constructor would fail a moment later reading
   * `handler.debug` off undefined.
   */
  class Query extends Promise {
    static get [Symbol.species]() { return Promise }

    constructor(strings, args, exec) {
      let resolve, reject
      super((a, b) => { resolve = a; reject = b })
      if (typeof strings === 'function') throw new TypeError('Query is not a promise constructor')
      this.strings = strings
      this.args = args
      this.tagged = Array.isArray(strings.raw)
      this.executed = false
      this._exec = exec
      this.resolve = (x) => resolve(x)
      this.reject = (e) => reject(e)
    }
    async handle() {
      if (this.executed) return
      this.executed = true
      await 1
      try {
        this.resolve(await this._exec(this))
      } catch (err) {
        this.reject(err)
      }
    }
    then(...a) {
      this.handle()
      return super.then(...a)
    }
    execute() { this.handle(); return this }
  }

  const exec = (q) => {
    const text = q.tagged ? q.strings.join('?') : q.strings[0]
    issued.push(text)
    if (/^explain/i.test(text)) {
      return onExplain ? onExplain(text) : []
    }
    if (throws) throw throws
    const rows = result || defaultRows()
    return rows
  }

  const sql = (strings, ...args) => new Query(strings, args, exec)
  sql.unsafe = (text, args = []) => new Query([text], args, exec)
  sql.issued = issued
  return sql
}

function defaultRows() {
  const rows = Array.from({ length: 3 }, (_, i) => ({ id: i, email: `u${i}@example.com` }))
  rows.count = 3
  rows.columns = [{}, {}]
  return rows
}

function collect() {
  const spans = []
  setSpanSink((s) => spans.push(s))
  return spans
}

test('instruments a handle and captures row counts', async () => {
  resetPostgresJsInstrumentation()
  resetPlanCache()
  const spans = collect()
  const sql = fakePostgresJs()

  assert.equal(instrumentPostgresJs(sql, { measureBytes: true, capturePlans: false }), true)
  const rows = await sql`select * from orders where id = ${42}`

  assert.equal(rows.length, 3, 'the caller must still get its real result')
  assert.equal(spans.length, 1)
  assert.equal(spans[0].kind, 'db')
  assert.equal(spans[0].attrs.rows, 3)
  assert.equal(spans[0].attrs.fields, 2)
  assert.ok(spans[0].attrs.bytes > 0)
  assert.equal(spans[0].name, 'select:orders')
  setSpanSink(() => {})
})

/*
 * The property that makes this adapter safer than the others: the values were
 * never in the string, so there is nothing to strip and nothing to miss.
 */
test('interpolated values never enter the statement at all', async () => {
  resetPostgresJsInstrumentation()
  resetPlanCache()
  const spans = collect()
  const sql = fakePostgresJs()
  instrumentPostgresJs(sql, { capturePlans: false })

  const email = 'alice@example.com'
  const ssn = '123-45-6789'
  await sql`select * from users where email = ${email} and ssn = ${ssn}`

  const text = spans[0].attrs.normalizedSql
  assert.doesNotMatch(text, /alice@example\.com/)
  assert.doesNotMatch(text, /123-45-6789/)
  assert.equal(text, 'select * from users where email = ? and ssn = ?')
  setSpanSink(() => {})
})

test('sql.unsafe goes through the normalizer, because that one is a real string', async () => {
  resetPostgresJsInstrumentation()
  resetPlanCache()
  const spans = collect()
  const sql = fakePostgresJs()
  instrumentPostgresJs(sql, { capturePlans: false })

  await sql.unsafe("select * from users where email = 'alice@example.com'")

  assert.doesNotMatch(spans[0].attrs.normalizedSql, /alice@example\.com/)
  assert.match(spans[0].attrs.normalizedSql, /select \* from users where email = \?/)
  setSpanSink(() => {})
})

test('awaiting the same query twice measures it once', async () => {
  resetPostgresJsInstrumentation()
  resetPlanCache()
  const spans = collect()
  const sql = fakePostgresJs()
  instrumentPostgresJs(sql, { capturePlans: false })

  const q = sql`select 1 from orders`
  await q
  await q

  assert.equal(spans.length, 1, 'one statement is one span however often it is awaited')
  setSpanSink(() => {})
})

test('credits queries to the enclosing function span', async () => {
  resetPostgresJsInstrumentation()
  resetPlanCache()
  const spans = collect()
  const rows = Array.from({ length: 30 }, (_, i) => ({ i }))
  rows.count = 30
  const sql = fakePostgresJs({ result: rows })
  instrumentPostgresJs(sql, { capturePlans: false })

  const parent = startSpan({ kind: KIND.FUNCTION, name: 'orders.getUserOrders' })
  await storage.run(parent, async () => {
    await sql`select 1 from orders`
    await sql`select 1 from order_items`
  })
  endSpan(parent)

  assert.equal(parent.dbCalls, 2)
  assert.equal(parent.dbRows, 60)
  setSpanSink(() => {})
})

test('a failing query still ends its span and still rejects', async () => {
  resetPostgresJsInstrumentation()
  resetPlanCache()
  const spans = collect()
  const boom = new Error('relation "nope" does not exist')
  const sql = fakePostgresJs({ throws: boom })
  instrumentPostgresJs(sql, { capturePlans: false })

  await assert.rejects(() => sql`select 1 from nope`, /does not exist/)
  assert.equal(spans.length, 1, 'a failed query must still be measured')
  // Requoted by the redactor, which keeps an identifier and normalizes the
  // quotes around it. The relation name survives because it names the bug.
  assert.equal(spans[0].error.message, "relation 'nope' does not exist")
  setSpanSink(() => {})
})

/*
 * Plan capture is the highest-value signal in the product and there is no reason
 * a postgres.js user should not get it — it is the same database.
 */
test('captures a plan, with parameters as $n and without measuring the EXPLAIN', async () => {
  resetPostgresJsInstrumentation()
  resetPlanCache()
  const spans = collect()
  const plan = [{ Plan: { 'Node Type': 'Seq Scan', 'Relation Name': 'orders' } }]
  const sql = fakePostgresJs({ onExplain: () => [{ 'QUERY PLAN': plan }] })
  instrumentPostgresJs(sql, { capturePlans: true })

  await sql`select * from orders where id = ${42}`
  await new Promise((r) => setImmediate(r))

  const explain = sql.issued.find((t) => /^explain/i.test(t))
  assert.ok(explain, 'an EXPLAIN should have been issued')
  assert.match(explain, /generic_plan/)
  assert.match(explain, /where id = \$1/, 'EXPLAIN needs $n, not the ? used for identity')

  // The agent's own statement must never be measured: crediting it to the
  // caller would double the fanout of whatever ran the first execution.
  assert.equal(spans.length, 1, 'the EXPLAIN must not produce a span of its own')
  setSpanSink(() => {})
})

/*
 * The driver's own bootstrap query. postgres.js reads pg_catalog.pg_type on
 * every connection before the application has asked for anything, and measuring
 * it puts an operation in the feed that no line of the customer's code produced.
 */
test('the driver’s own catalog lookup is not an operation', async () => {
  resetPostgresJsInstrumentation()
  resetPlanCache()
  const spans = collect()
  const sql = fakePostgresJs()
  instrumentPostgresJs(sql, { capturePlans: false })

  await sql`select b.oid, b.typarray from pg_catalog.pg_type a
            left join pg_catalog.pg_type b on b.oid = a.typelem`
  assert.equal(spans.length, 0)

  // A table of the application's own that merely looks similar is unaffected.
  await sql`select * from pg_type_overrides where id = ${1}`
  assert.equal(spans.length, 1)
  setSpanSink(() => {})
})

test('rejects a handle that is not a postgres.js instance', () => {
  resetPostgresJsInstrumentation()
  assert.equal(instrumentPostgresJs(null, {}), false)
  assert.equal(instrumentPostgresJs({}, {}), false)
  assert.equal(instrumentPostgresJs(() => {}, {}), false)
})

/*
 * Against the real library. The probe trick — building a query to reach its
 * class — is an assumption about postgres.js internals, and this is what tells
 * us the day it stops holding.
 */
test('the real postgres.js exposes the surface this adapter hooks', async () => {
  resetPostgresJsInstrumentation()
  const postgres = (await import('postgres')).default
  const sql = postgres({ host: '127.0.0.1', port: 1, database: 'x', username: 'x' })

  const probe = sql`select 1`
  const Query = Object.getPrototypeOf(probe).constructor
  assert.equal(Query.name, 'Query')
  assert.equal(typeof Query.prototype.handle, 'function')
  assert.equal(probe.executed, false, 'building a query must not run it')
  assert.deepEqual(probe.strings.slice(), ['select 1'])
  assert.equal(probe.tagged, true)

  // A tagged template really does keep its values out of the string.
  const withValue = sql`select * from t where id = ${99}`
  assert.equal(withValue.strings.join('?'), 'select * from t where id = ?')
  assert.deepEqual(withValue.args, [99])

  const before = Query.prototype.handle
  assert.equal(instrumentPostgresJs(sql, { capturePlans: false }), true)
  assert.notEqual(Query.prototype.handle, before, 'the patch must have taken')
  Query.prototype.handle = before
})
