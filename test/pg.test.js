import { test } from 'node:test'
import assert from 'node:assert/strict'
import { instrumentPg, resetPgInstrumentation } from '../src/instrument/pg.js'
import { setSpanSink, storage, startSpan, endSpan, KIND } from '../src/tracer.js'

/** A stand-in for a workspace-local copy of `pg` — a distinct module object the
 *  agent could never have reached by resolving from process.cwd(). */
function fakePg({ rowCount = 3, throws = null } = {}) {
  class Client {
    async query() {
      if (throws) throw throws
      return {
        rowCount,
        rows: Array.from({ length: rowCount }, (_, i) => ({ id: i, email: `u${i}@example.com` })),
        fields: [{}, {}],
      }
    }
  }
  return { Client }
}

function collect() {
  const spans = []
  setSpanSink((s) => spans.push(s))
  return spans
}

test('instruments an explicitly supplied pg module and captures row counts', async () => {
  resetPgInstrumentation()
  const spans = collect()
  const pg = fakePg({ rowCount: 3 })

  assert.equal(instrumentPg(pg, { measureBytes: true }), true)
  const res = await new pg.Client().query('select * from orders where id = $1', [1])

  assert.equal(res.rowCount, 3, 'the caller must still get its real result')
  assert.equal(spans.length, 1)
  assert.equal(spans[0].kind, 'db')
  assert.equal(spans[0].attrs.rows, 3, 'row count is the signal; it must be captured')
  assert.equal(spans[0].attrs.fields, 2)
  assert.ok(spans[0].attrs.bytes > 0, 'payload size should be estimated')
  setSpanSink(() => {})
})

test('never transmits literals from the query text', async () => {
  resetPgInstrumentation()
  const spans = collect()
  const pg = fakePg()

  instrumentPg(pg, {})
  await new pg.Client().query(
    "select * from users where email = 'alice@example.com' and ssn = '123-45-6789'"
  )

  const sql = spans[0].attrs.normalizedSql
  assert.doesNotMatch(sql, /alice@example\.com/, 'PII must not survive normalization')
  assert.doesNotMatch(sql, /123-45-6789/)
  assert.doesNotMatch(sql, /'/, 'no string literal should remain at all')
  // Shape is preserved so the query stays identifiable and groupable.
  assert.match(sql, /select \* from users where email = \? and ssn = \?/)
  setSpanSink(() => {})
})

test('credits queries to the enclosing function span', async () => {
  resetPgInstrumentation()
  const spans = collect()
  const pg = fakePg({ rowCount: 30 })
  instrumentPg(pg, {})

  const parent = startSpan({ kind: KIND.FUNCTION, name: 'orders.getUserOrders' })
  await storage.run(parent, async () => {
    const client = new pg.Client()
    await client.query('select 1 from orders')
    await client.query('select 1 from order_items')
  })
  endSpan(parent)

  // This attribution is the whole product: N+1 detection is a count of db spans
  // credited to the function above them, not anything the query itself reports.
  assert.equal(parent.dbCalls, 2, 'both queries must be credited to the parent')
  assert.equal(parent.dbRows, 60, 'rows must aggregate onto the parent')
  assert.equal(spans.filter((s) => s.kind === 'db').length, 2)
  setSpanSink(() => {})
})

test('a failing query still ends its span and rethrows', async () => {
  resetPgInstrumentation()
  const spans = collect()
  const boom = new Error('relation "nope" does not exist')
  const pg = fakePg({ throws: boom })
  instrumentPg(pg, {})

  await assert.rejects(() => new pg.Client().query('select 1 from nope'), /does not exist/)
  assert.equal(spans.length, 1, 'a failed query must still be measured')
  // Recorded through the redactor, which requotes an identifier rather than
  // keeping the database's double quotes. The relation name survives because it
  // is the half that names the bug.
  assert.equal(spans[0].error.message, "relation 'nope' does not exist")
  setSpanSink(() => {})
})

test('a database error does not carry the value that caused it', async () => {
  /*
   * Postgres writes the offending row into the error itself:
   *
   *   duplicate key value violates unique constraint "users_email_key"
   *   DETAIL: Key (email)=(alice@example.com) already exists.
   *
   * So this leak is not the application's doing and cannot be fixed by asking
   * people to write better messages. Every agent sends error text through the
   * same redactor the browser agent has always used for client errors.
   */
  resetPgInstrumentation()
  const spans = collect()
  const boom = new Error(
    'duplicate key value violates unique constraint "users_email_key" ' +
      'DETAIL: Key (email)=(alice@example.com) already exists.'
  )
  const pg = fakePg({ throws: boom })
  instrumentPg(pg, {})

  await assert.rejects(() => new pg.Client().query('insert into users (email) values ($1)'))
  const { message } = spans[0].error
  assert.ok(!message.includes('alice@example.com'), `address survived: ${message}`)
  assert.ok(message.includes('users_email_key'), `constraint name lost: ${message}`)
  setSpanSink(() => {})
})

test('rejects a non-module handle instead of silently doing nothing', () => {
  resetPgInstrumentation()
  // Passing `new Pool()` instead of the module is the obvious mistake; it must
  // not look like success.
  assert.equal(instrumentPg({ Client: {} }, {}), false)
})
