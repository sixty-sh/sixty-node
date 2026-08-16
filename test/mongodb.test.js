import { test } from 'node:test'
import assert from 'node:assert/strict'
import { AbstractCursor, ObjectId } from 'mongodb'
import { instrumentMongodb, resetMongodbInstrumentation } from '../src/instrument/mongodb.js'
import { setSpanSink, storage, startSpan, endSpan, KIND } from '../src/tracer.js'

/**
 * A cursor that runs the driver's REAL `toArray` and `Symbol.asyncIterator` over
 * stub internals.
 *
 * This matters more than the usual fake. How a Mongo cursor delivers documents
 * is the one thing this adapter cannot get right by reasoning about it: the
 * iterator calls `next()` once per *batch* and then drains the remainder with
 * `readBufferedDocuments()`, which nothing else observes. A hand-written fake
 * would have been written to match whatever the adapter already assumed.
 */
function realishCursor(batches) {
  const cursor = Object.create(AbstractCursor.prototype)
  let batch = 0
  let buffer = []
  const def = (k, v) => Object.defineProperty(cursor, k, { value: v, writable: true, configurable: true })

  def('signal', undefined)
  def('closed', false)
  def('isKilled', false)
  def('transform', null)
  def('isClosed', false)
  /*
   * The exhaustion state, modelled because the driver's iterator reads it and
   * leaves *before* calling `next()` once the cursor is dead and its buffer is
   * empty — and then skips its own `close()`, because exhaustion already marked
   * the cursor closed.
   *
   * A stub without this always ends by returning null from `next`, which is a
   * path the real driver takes only when a cursor is drained by hand. Every
   * `for await` in the world would end the other way, unmeasured, and the tests
   * would say it was fine.
   */
  def('cursorId', 1)
  def('isDead', false)
  Object.defineProperty(cursor, 'documents', {
    get: () => ({ length: buffer.length }),
    configurable: true,
  })
  /*
   * The buffer is the point. A round trip fills it with a batch; `next` shifts
   * one document off it and only goes back to the server when it is empty, while
   * `readBufferedDocuments` takes everything left without a round trip. That is
   * why `toArray` sees every document while calling `next` once per batch.
   */
  def('next', async () => {
    if (!buffer.length) {
      if (batch >= batches.length) {
        def('isDead', true)
        return null
      }
      buffer = batches[batch++].slice()
      // The last batch tells the client the cursor is finished, which is why a
      // drained iteration never asks again.
      if (batch >= batches.length) def('isDead', true)
    }
    return buffer.shift()
  })
  def('readBufferedDocuments', () => {
    const b = buffer
    buffer = []
    return b
  })
  // What separates a server round trip from a read out of the last batch.
  def('bufferedCount', () => buffer.length)
  // Not called by the driver's iterator when the cursor exhausted naturally:
  // `if (!this.isClosed) await this.close()`, and it already is.
  def('close', async () => def('isClosed', true))
  return cursor
}

const docs = (n, from = 0) =>
  Array.from({ length: n }, (_, i) => ({ _id: new ObjectId(), n: from + i, email: `u${i}@example.com` }))

function fakeMongo({ batches = [docs(3)], awaited = {}, throws = null } = {}) {
  class Collection {
    constructor(name = 'orders') {
      this.collectionName = name
    }
    find() {
      if (throws) throw throws
      return realishCursor(batches)
    }
    aggregate() {
      return realishCursor(batches)
    }
    async findOne() {
      if (throws) throw throws
      return awaited.findOne !== undefined ? awaited.findOne : { _id: 1 }
    }
    async insertMany() { return awaited.insertMany ?? { insertedCount: 4 } }
    async updateMany() { return awaited.updateMany ?? { matchedCount: 9, modifiedCount: 7 } }
    async deleteMany() { return awaited.deleteMany ?? { deletedCount: 5 } }
    async countDocuments() { return awaited.countDocuments ?? 1_000_000 }
    async distinct() { return awaited.distinct ?? ['a', 'b'] }
    async bulkWrite() { return awaited.bulkWrite ?? { insertedCount: 1, modifiedCount: 2, deletedCount: 3, upsertedCount: 0 } }
  }
  return { Collection }
}

function collect() {
  const spans = []
  setSpanSink((s) => spans.push(s))
  return spans
}

const setup = (opts) => {
  resetMongodbInstrumentation()
  const spans = collect()
  const mongo = fakeMongo(opts)
  instrumentMongodb(mongo, { measureBytes: true })
  return { spans, Collection: mongo.Collection }
}

// ------------------------------------------------------------------ cursors

/*
 * The headline test, and the reason the fake above uses the driver's own
 * toArray: ten documents arrive in two batches, so `next` is called twice.
 * Counting the base path would report 2 — and this product exists to notice a
 * query that went from 30 documents to 30,000.
 */
test('toArray counts every document, not one per batch', async () => {
  const { spans, Collection } = setup({ batches: [docs(5), docs(5, 5)] })

  const out = await new Collection('orders').find({ status: 'open' }).toArray()

  assert.equal(out.length, 10, 'the caller must get all ten')
  assert.equal(spans.length, 1)
  assert.equal(spans[0].attrs.rows, 10, 'and all ten must be measured')
  assert.equal(spans[0].kind, 'db')
  assert.equal(spans[0].name, 'find:orders')
  assert.ok(spans[0].attrs.bytes > 0)
  setSpanSink(() => {})
})

test('for await counts every document exactly once', async () => {
  const { spans, Collection } = setup({ batches: [docs(3), docs(2, 3)] })

  let seen = 0
  for await (const _doc of new Collection('orders').find({})) seen += 1

  assert.equal(seen, 5)
  assert.equal(spans.length, 1)
  assert.equal(spans[0].attrs.rows, 5)
  setSpanSink(() => {})
})

/*
 * The most ordinary thing anyone does with a cursor, and the one that reported
 * nothing at all: an iteration that runs to completion never sees `next()`
 * return null and never reaches the driver's `close()`, so both signals the span
 * used to end on fail to fire.
 */
test('a loop that runs to completion still emits its span', async () => {
  const { spans, Collection } = setup({ batches: [docs(3), docs(2, 3)] })

  let seen = 0
  for await (const _doc of new Collection('orders').find({})) seen += 1

  assert.equal(seen, 5)
  assert.equal(spans.length, 1, 'a drained cursor must report, not vanish')
  assert.equal(spans[0].attrs.rows, 5)
})

test('the driver never has to be asked twice at the end', async () => {
  // Proves the fake models the real exhaustion path rather than the hand-drained
  // one: the iterator leaves without a final null-returning `next`.
  const { Collection } = setup({ batches: [docs(2)] })
  const cursor = new Collection('orders').find({})
  let calls = 0
  const realNext = cursor.next.bind(cursor)
  cursor.next = (...a) => { calls += 1; return realNext(...a) }

  for await (const _doc of cursor) { /* drain */ }

  assert.equal(calls, 2, 'two documents, two next() calls, and no third asking for null')
})

test('forEach is not double counted', async () => {
  // forEach is built on the same iterator as everything else, so wrapping it as
  // well as `next` would count every document twice.
  const { spans, Collection } = setup({ batches: [docs(4)] })

  let seen = 0
  await new Collection('orders').find({}).forEach(() => { seen += 1 })

  assert.equal(seen, 4)
  assert.equal(spans[0].attrs.rows, 4, 'four documents, counted once each')
  setSpanSink(() => {})
})

test('breaking out of a loop early still closes the span', async () => {
  // Otherwise an abandoned cursor leaves a span open that nothing ever emits,
  // and the operation silently stops being reported at all.
  const { spans, Collection } = setup({ batches: [docs(5), docs(5, 5)] })

  for await (const _doc of new Collection('orders').find({})) break

  assert.equal(spans.length, 1, 'the span must be emitted even though nobody drained the cursor')
  assert.ok(spans[0].attrs.rows >= 1)
  setSpanSink(() => {})
})

test('a cursor nobody consumes reports nothing, because nothing was asked', async () => {
  const { spans, Collection } = setup()

  new Collection('orders').find({ status: 'open' })
  await new Promise((r) => setImmediate(r))

  assert.equal(spans.length, 0, 'an unconsumed find sends no query to the server')
  setSpanSink(() => {})
})

test('an aggregation is measured like any other cursor', async () => {
  const { spans, Collection } = setup({ batches: [docs(6)] })

  const out = await new Collection('orders')
    .aggregate([{ $match: { status: 'open' } }, { $group: { _id: '$customer' } }])
    .toArray()

  assert.equal(out.length, 6)
  assert.equal(spans[0].attrs.rows, 6)
  assert.equal(spans[0].name, 'aggregate:orders')
  setSpanSink(() => {})
})

// ------------------------------------------------------------------ round trips

/*
 * The cost SQL does not have. Thirty thousand documents at the default batch
 * size of 101 is three hundred network waits, and `rows` cannot see any of it:
 * the query returns exactly what it always returned and simply became slow.
 */
test('round trips are counted per batch, not per document', async () => {
  const { spans, Collection } = setup({ batches: [docs(5), docs(5, 5), docs(5, 10)] })

  const out = await new Collection('orders').find({}).toArray()

  assert.equal(out.length, 15)
  assert.equal(spans[0].attrs.rows, 15)
  assert.equal(spans[0].attrs.roundTrips, 3, 'three batches is three waits')
  setSpanSink(() => {})
})

test('a single-batch read is one round trip, not two', async () => {
  // The last `next` of every cursor finds an empty buffer and returns null.
  // Counting that would double the number on every small query.
  const { spans, Collection } = setup({ batches: [docs(4)] })

  await new Collection('orders').find({}).toArray()

  assert.equal(spans[0].attrs.roundTrips, 1)
  setSpanSink(() => {})
})

test('iterating a batch document by document is still one round trip', async () => {
  const { spans, Collection } = setup({ batches: [docs(5)] })

  let seen = 0
  for await (const _doc of new Collection('orders').find({})) seen += 1

  assert.equal(seen, 5)
  assert.equal(spans[0].attrs.roundTrips, 1, 'five documents came back in one answer')
  setSpanSink(() => {})
})

test('an operation that is not a cursor is one round trip', async () => {
  const { spans, Collection } = setup()

  await new Collection('orders').findOne({ a: 1 })
  await new Collection('orders').updateMany({ a: 1 }, { $set: { b: 2 } })

  assert.equal(spans[0].attrs.roundTrips, 1)
  assert.equal(spans[1].attrs.roundTrips, 1)
  setSpanSink(() => {})
})

test('a read that finds nothing still asked the server once', async () => {
  const { spans, Collection } = setup({ batches: [] })

  const out = await new Collection('orders').find({ nope: true }).toArray()

  assert.equal(out.length, 0)
  assert.equal(spans[0].attrs.rows, 0)
  assert.equal(spans[0].attrs.roundTrips, 1)
  setSpanSink(() => {})
})

// ------------------------------------------------------------------ identity

test('filter values never reach the identity', async () => {
  const { spans, Collection } = setup()

  await new Collection('users')
    .find({ email: 'alice@example.com', ssn: '123-45-6789', age: { $gte: 30 } })
    .toArray()

  const id = spans[0].attrs.normalizedSql
  assert.doesNotMatch(id, /alice@example\.com/)
  assert.doesNotMatch(id, /123-45-6789/)
  assert.doesNotMatch(id, /30/)
  assert.match(id, /^find users /)
  assert.match(id, /age\{\$gte\}/, 'operators are structure and are kept')
  setSpanSink(() => {})
})

/*
 * ObjectId carries its bytes as own properties i0…i3. Walking one would put four
 * meaningless keys into the identity of nearly every query in the application.
 */
test('an ObjectId is a value, not a structure to walk into', async () => {
  const { spans, Collection } = setup()

  await new Collection('users').find({ _id: new ObjectId() }).toArray()

  const id = spans[0].attrs.normalizedSql
  assert.doesNotMatch(id, /i0|i1|i2|i3/)
  assert.match(id, /\{_id\}/)
  setSpanSink(() => {})
})

test('the same query with different values is one operation', async () => {
  const { spans, Collection } = setup()
  const c = new Collection('users')

  await c.find({ email: 'a@example.com' }).toArray()
  await c.find({ email: 'b@example.com' }).toArray()

  assert.equal(spans[0].attrs.normalizedSql, spans[1].attrs.normalizedSql)
  setSpanSink(() => {})
})

test('batch size does not fragment identity', async () => {
  const { spans, Collection } = setup()
  const c = new Collection('users')

  await c.find({ _id: { $in: [1, 2, 3] } }).toArray()
  await c.find({ _id: { $in: Array.from({ length: 900 }, (_, i) => i) } }).toArray()

  assert.equal(spans[0].attrs.normalizedSql, spans[1].attrs.normalizedSql)
  setSpanSink(() => {})
})

/*
 * A pipeline is an ordered structure whose stages differ from one another, so
 * the first-element rule that is right for a value list is wrong here: it would
 * make every pipeline starting with $match one operation, hiding the $lookup
 * that turned a query into an N+1.
 */
test('a pipeline is identified by all of its stages, in order', async () => {
  const { spans, Collection } = setup()
  const c = new Collection('orders')

  await c.aggregate([{ $match: { status: 'x' } }, { $group: { _id: '$c' } }]).toArray()
  await c.aggregate([{ $match: { status: 'x' } }, { $lookup: { from: 'u' } }, { $unwind: '$u' }]).toArray()
  await c.aggregate([{ $group: { _id: '$c' } }, { $match: { status: 'x' } }]).toArray()

  const ids = spans.map((s) => s.attrs.normalizedSql)
  assert.equal(new Set(ids).size, 3, 'three different pipelines are three operations')
  assert.match(ids[1], /\$lookup/)
  assert.notEqual(ids[0], ids[2], 'order is part of what a pipeline is')
  setSpanSink(() => {})
})

// ------------------------------------------------------------------ writes

test('rows means documents affected for a write, as it does everywhere else', async () => {
  const { spans, Collection } = setup()
  const c = new Collection('orders')

  await c.insertMany([{ a: 1 }, { a: 2 }])
  await c.updateMany({ status: 'a' }, { $set: { status: 'b' } })
  await c.deleteMany({ status: 'b' })
  await c.bulkWrite([])

  assert.equal(spans[0].attrs.rows, 4, 'insertedCount')
  assert.equal(spans[1].attrs.rows, 7, 'modifiedCount')
  assert.equal(spans[2].attrs.rows, 5, 'deletedCount')
  assert.equal(spans[3].attrs.rows, 6, 'every kind of change a bulk write made')
  setSpanSink(() => {})
})

test('a count returns one document, not as many as it counted', async () => {
  // Otherwise the first collection to grow looks like the regression this
  // product exists to report.
  const { spans, Collection } = setup()

  await new Collection('orders').countDocuments({ status: 'open' })

  assert.equal(spans[0].attrs.rows, 1)
  setSpanSink(() => {})
})

test('findOne reports whether it found anything', async () => {
  const found = setup()
  await new found.Collection('users').findOne({ email: 'a@example.com' })
  assert.equal(found.spans[0].attrs.rows, 1)

  const missing = setup({ awaited: { findOne: null } })
  await new missing.Collection('users').findOne({ email: 'nobody@example.com' })
  assert.equal(missing.spans[0].attrs.rows, 0)
  setSpanSink(() => {})
})

// ------------------------------------------------------------------ context

test('credits operations to the enclosing function span', async () => {
  const { Collection } = setup({ batches: [docs(30)] })

  const parent = startSpan({ kind: KIND.FUNCTION, name: 'orders.enrichOrders' })
  await storage.run(parent, async () => {
    const c = new Collection('orders')
    await c.find({ a: 1 }).toArray()
    await c.find({ b: 2 }).toArray()
  })
  endSpan(parent)

  // The N+1 signal, which is worth more here than in SQL: a populate() in a loop
  // is the most common way one is born.
  assert.equal(parent.dbCalls, 2, 'both reads credited to the function above them')
  assert.equal(parent.dbRows, 60)
  setSpanSink(() => {})
})

test('a failing operation is measured and rethrows unchanged', async () => {
  const boom = new Error('E11000 duplicate key error')
  const { spans, Collection } = setup({ throws: boom })

  await assert.rejects(() => new Collection('users').findOne({ a: 1 }), /duplicate key/)
  assert.equal(spans.length, 1)
  assert.equal(spans[0].error.message, boom.message)
  setSpanSink(() => {})
})

// ------------------------------------------------------------------ delegation

/*
 * The driver serves some collection methods with other collection methods:
 * `findOne` runs a `find`, `insertMany` runs a `bulkWrite`, `countDocuments`
 * runs an `aggregate`. Patching the prototype catches both halves.
 *
 * Left alone, every `findOne` in an application — usually the most common read
 * there is — reports as two database calls, which doubles the fanout of the
 * function around it. Fanout is the N+1 signal, so the product would
 * manufacture the finding it exists to report, against code that is fine.
 */
test('a method the driver serves with another method is still one operation', async () => {
  resetMongodbInstrumentation()
  const spans = collect()

  class Collection {
    constructor() { this.collectionName = 'orders' }
    find() { return realishCursor([docs(1)]) }
    aggregate() { return realishCursor([docs(1)]) }
    async bulkWrite() { return { insertedCount: 2 } }
    // Exactly how the real driver implements these.
    async findOne(filter) { return this.find(filter).next() }
    async insertMany(documents) { return this.bulkWrite(documents.map((d) => ({ insertOne: d }))) }
    async countDocuments(filter) { await this.aggregate([{ $match: filter }]).toArray(); return 1 }
  }
  instrumentMongodb({ Collection }, {})

  const c = new Collection()
  await c.findOne({ a: 1 })
  assert.deepEqual(spans.splice(0).map((s) => s.name), ['findOne:orders'], 'not also find:orders')

  await c.insertMany([{ a: 1 }, { a: 2 }])
  assert.deepEqual(spans.splice(0).map((s) => s.name), ['insertMany:orders'])

  await c.countDocuments({ a: 1 })
  assert.deepEqual(spans.splice(0).map((s) => s.name), ['countDocuments:orders'])
  setSpanSink(() => {})
})

test('a query the application itself nests is still measured', async () => {
  // The guard must not swallow a real second query: only the driver's own
  // delegation happens inside our dispatch, and a caller's nested read does not.
  resetMongodbInstrumentation()
  const spans = collect()
  const mongo = fakeMongo({ batches: [docs(2)] })
  instrumentMongodb(mongo, {})

  const c = new mongo.Collection('orders')
  for await (const _doc of c.find({})) {
    await new mongo.Collection('users').findOne({ a: 1 })
  }

  const names = spans.map((s) => s.name)
  assert.equal(names.filter((n) => n === 'findOne:users').length, 2, 'both nested reads counted')
  assert.ok(names.includes('find:orders'))
  setSpanSink(() => {})
})

// ------------------------------------------------------------------ the real driver

test('the real mongodb has the surface this adapter patches', async () => {
  resetMongodbInstrumentation()
  const mongo = await import('mongodb')

  const proto = mongo.Collection.prototype
  for (const method of ['find', 'aggregate', 'findOne', 'insertMany', 'updateMany', 'deleteMany', 'countDocuments', 'bulkWrite', 'distinct']) {
    assert.equal(typeof proto[method], 'function', `Collection.${method} must exist`)
  }

  // The cursor contract the counting depends on.
  const cursor = AbstractCursor.prototype
  for (const method of ['toArray', 'next', 'tryNext', 'forEach', 'close']) {
    assert.equal(typeof cursor[method], 'function', `cursor.${method} must exist`)
  }
  assert.equal(typeof cursor[Symbol.asyncIterator], 'function')

  const before = proto.find
  assert.equal(instrumentMongodb(mongo, {}), true)
  assert.notEqual(proto.find, before, 'the patch must have taken')
  assert.notEqual(proto.findOne, undefined)
})
