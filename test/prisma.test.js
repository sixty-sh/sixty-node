import { test } from 'node:test'
import assert from 'node:assert/strict'
import { instrumentPrisma } from '../src/instrument/prisma.js'
import { setSpanSink, storage, startSpan, endSpan, KIND } from '../src/tracer.js'
import { markDriverInstrumented, resetShared } from '@sixty-sh/core/shared'

/**
 * A stand-in for PrismaClient implementing the documented `$extends` contract:
 * `query.$allOperations` is called with { model, operation, args, query } and
 * must return what `query(args)` resolves to.
 */
function fakePrisma(respond) {
  return {
    $extends({ query }) {
      const run = query.$allOperations
      const call = (model, operation, args) =>
        run({ model, operation, args, query: (a) => respond(model, operation, a) })
      return {
        user: {
          findMany: (args) => call('User', 'findMany', args),
          findUnique: (args) => call('User', 'findUnique', args),
          create: (args) => call('User', 'create', args),
          updateMany: (args) => call('User', 'updateMany', args),
          count: (args) => call('User', 'count', args),
        },
        $queryRaw: (...args) => call(undefined, '$queryRaw', args),
        $queryRawUnsafe: (...args) => call(undefined, '$queryRawUnsafe', args),
      }
    },
  }
}

function collect() {
  const spans = []
  setSpanSink((s) => spans.push(s))
  return spans
}

const rows = (n) => Array.from({ length: n }, (_, i) => ({ id: i, email: `u${i}@example.com` }))

test('measures a model operation and counts the rows it returned', async () => {
  const spans = collect()
  const prisma = instrumentPrisma(fakePrisma(() => rows(3)), { measureBytes: true })

  const out = await prisma.user.findMany({ where: { status: 'active' } })

  assert.equal(out.length, 3, 'the caller must still get its real result')
  assert.equal(spans.length, 1)
  assert.equal(spans[0].kind, 'db')
  assert.equal(spans[0].attrs.rows, 3)
  assert.ok(spans[0].attrs.bytes > 0)
  assert.equal(spans[0].name, 'findMany:user')
  setSpanSink(() => {})
})

/*
 * The property the whole adapter rests on: the walk emits keys, so a value has
 * no path to the wire even when it is the thing being searched for.
 */
test('argument values never reach the identity', async () => {
  const spans = collect()
  const prisma = instrumentPrisma(fakePrisma(() => rows(1)), {})

  await prisma.user.findUnique({
    where: { email: 'alice@example.com', ssn: '123-45-6789' },
    select: { id: true, email: true },
  })

  const id = spans[0].attrs.normalizedSql
  assert.doesNotMatch(id, /alice@example\.com/)
  assert.doesNotMatch(id, /123-45-6789/)
  assert.match(id, /^findUnique user /)
  assert.match(id, /where\{email,ssn\}/)
  assert.match(id, /select\{email,id\}/)
  setSpanSink(() => {})
})

test('the same query with different values is one operation', async () => {
  const spans = collect()
  const prisma = instrumentPrisma(fakePrisma(() => rows(1)), {})

  await prisma.user.findUnique({ where: { email: 'a@example.com' } })
  await prisma.user.findUnique({ where: { email: 'b@example.com' } })

  assert.equal(spans[0].attrs.normalizedSql, spans[1].attrs.normalizedSql)
  setSpanSink(() => {})
})

test('key order does not split one query into two operations', async () => {
  const spans = collect()
  const prisma = instrumentPrisma(fakePrisma(() => rows(1)), {})

  await prisma.user.findMany({ where: { status: 'a', name: 'b' } })
  await prisma.user.findMany({ where: { name: 'b', status: 'a' } })

  assert.equal(spans[0].attrs.normalizedSql, spans[1].attrs.normalizedSql)
  setSpanSink(() => {})
})

test('batch size does not fragment identity', async () => {
  const spans = collect()
  const prisma = instrumentPrisma(fakePrisma(() => rows(2)), {})

  await prisma.user.findMany({ where: { id: { in: [1, 2, 3] } } })
  await prisma.user.findMany({ where: { id: { in: Array.from({ length: 900 }, (_, i) => i) } } })

  assert.equal(spans[0].attrs.normalizedSql, spans[1].attrs.normalizedSql)
  assert.match(spans[0].attrs.normalizedSql, /where\{id\{in\}\}/)
  setSpanSink(() => {})
})

test('different shapes are different operations', async () => {
  const spans = collect()
  const prisma = instrumentPrisma(fakePrisma(() => rows(1)), {})

  await prisma.user.findMany({ where: { status: 'a' } })
  await prisma.user.findMany({ where: { createdAt: { gte: new Date(0) } } })

  assert.notEqual(spans[0].attrs.normalizedSql, spans[1].attrs.normalizedSql)
  setSpanSink(() => {})
})

test('a write reports rows affected', async () => {
  const spans = collect()
  const prisma = instrumentPrisma(fakePrisma(() => ({ count: 7 })), {})

  await prisma.user.updateMany({ where: { status: 'a' }, data: { status: 'b' } })

  assert.equal(spans[0].attrs.rows, 7)
  setSpanSink(() => {})
})

test('a scalar result is one row, not that many rows', async () => {
  // `count` resolves to a number. Reporting it as the row count would say a
  // count over a million-row table returned a million rows.
  const spans = collect()
  const prisma = instrumentPrisma(fakePrisma(() => 1_000_000), {})

  await prisma.user.count({ where: { status: 'a' } })

  assert.equal(spans[0].attrs.rows, 1)
  setSpanSink(() => {})
})

test('a tagged raw query keeps its values out of the statement', async () => {
  const spans = collect()
  const prisma = instrumentPrisma(fakePrisma(() => rows(2)), {})

  const strings = Object.assign(['select * from users where email = ', ''], {
    raw: ['select * from users where email = ', ''],
  })
  await prisma.$queryRaw(strings, 'alice@example.com')

  assert.doesNotMatch(spans[0].attrs.normalizedSql, /alice@example\.com/)
  assert.equal(spans[0].attrs.normalizedSql, 'select * from users where email = ?')
  assert.equal(spans[0].name, 'select:users', 'raw SQL is named like all the other SQL')
  setSpanSink(() => {})
})

test('an unsafe raw query goes through the normalizer', async () => {
  const spans = collect()
  const prisma = instrumentPrisma(fakePrisma(() => rows(1)), {})

  await prisma.$queryRawUnsafe("select * from users where email = 'alice@example.com'")

  assert.doesNotMatch(spans[0].attrs.normalizedSql, /alice@example\.com/)
  assert.match(spans[0].attrs.normalizedSql, /select \* from users where email = \?/)
  setSpanSink(() => {})
})

test('credits queries to the enclosing function span', async () => {
  const spans = collect()
  const prisma = instrumentPrisma(fakePrisma(() => rows(30)), {})

  const parent = startSpan({ kind: KIND.FUNCTION, name: 'orders.getUserOrders' })
  await storage.run(parent, async () => {
    await prisma.user.findMany({ where: { a: 1 } })
    await prisma.user.findMany({ where: { b: 2 } })
  })
  endSpan(parent)

  // The N+1 signal, which is the reason Prisma users need this adapter at all:
  // `include` and a loop over relations is how most of them are born.
  assert.equal(parent.dbCalls, 2)
  assert.equal(parent.dbRows, 60)
  setSpanSink(() => {})
})

test('a failing operation is measured and still throws', async () => {
  const spans = collect()
  const boom = new Error('Unique constraint failed')
  const prisma = instrumentPrisma(
    fakePrisma(() => { throw boom }),
    {}
  )

  await assert.rejects(() => prisma.user.create({ data: { email: 'a@example.com' } }), /Unique/)
  assert.equal(spans.length, 1, 'a failed query must still be measured')
  assert.equal(spans[0].error.message, boom.message)
  setSpanSink(() => {})
})

/*
 * Prisma 7 dropped engine-managed connections: a client is built on a driver
 * adapter, so its SQL runs through `pg` — which this agent already instruments.
 * Measuring in both places describes one query twice, and since both spans are
 * `db` kind the function above them counts two calls and twice the rows: an N+1
 * finding against code that issued one call.
 *
 * The two spans are not parent and child — Prisma runs the adapter across a
 * boundary that does not carry our async context — so this cannot be detected
 * from the spans and has to be decided from what the client is built on.
 */
const clientWith = (adapterName, respond = () => [{ id: 1 }]) => ({
  _engineConfig: adapterName ? { adapter: { adapterName, provider: 'postgres' } } : {},
  $extends({ query }) {
    return {
      user: {
        findMany: (args) =>
          query.$allOperations({ model: 'User', operation: 'findMany', args, query: async () => respond() }),
      },
    }
  },
})

test('stays silent when the driver underneath is already reporting', async () => {
  resetShared()
  markDriverInstrumented('postgres')
  const spans = collect()

  const prisma = instrumentPrisma(clientWith('@prisma/adapter-pg'), {})
  const out = await prisma.user.findMany({ where: { a: 1 } })

  assert.equal(out.length, 1, 'the caller still gets its result')
  assert.equal(spans.length, 0, 'the SQL layer owns this query')
  setSpanSink(() => {})
})

test('speaks up when nothing underneath is watching', async () => {
  // Same client, but no driver was patched — so this layer is the only witness.
  resetShared()
  const spans = collect()

  const prisma = instrumentPrisma(clientWith('@prisma/adapter-pg'), {})
  await prisma.user.findMany({ where: { a: 1 } })

  assert.equal(spans.length, 1)
  setSpanSink(() => {})
})

test('an adapter that talks to a service, not a driver, is still measured here', async () => {
  // @prisma/adapter-neon reports provider "postgres" but speaks HTTP, so `pg`
  // never sees those queries. Deferring to it would lose them entirely.
  resetShared()
  markDriverInstrumented('postgres')
  const spans = collect()

  const prisma = instrumentPrisma(clientWith('@prisma/adapter-neon'), {})
  await prisma.user.findMany({ where: { a: 1 } })

  assert.equal(spans.length, 1)
  setSpanSink(() => {})
})

test('a Prisma with no adapter at all is measured here', async () => {
  // Prisma 6 and earlier: the queries run in a Rust engine no patch can see.
  resetShared()
  markDriverInstrumented('postgres')
  const spans = collect()

  const prisma = instrumentPrisma(clientWith(null), {})
  await prisma.user.findMany({ where: { a: 1 } })

  assert.equal(spans.length, 1)
  setSpanSink(() => {})
})

test('a client too old to extend is returned untouched rather than broken', () => {
  const bare = { user: {} }
  assert.equal(instrumentPrisma(bare, {}), bare)
})

test('an argument shape that cannot be walked does not fail the query', async () => {
  const spans = collect()
  const prisma = instrumentPrisma(fakePrisma(() => rows(1)), {})

  const circular = { where: {} }
  circular.where.self = circular

  const out = await prisma.user.findMany(circular)
  assert.equal(out.length, 1, 'the application must survive anything this walk meets')
  assert.equal(spans.length, 1)
  setSpanSink(() => {})
})
