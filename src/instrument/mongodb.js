/**
 * MongoDB instrumentation.
 *
 * The third data model this agent measures, and the first that is not SQL. Every
 * signal downstream — rows per call, calls per invocation, payload size, error
 * rate — is defined on span attributes rather than on statements, so the feed,
 * the detector, the triage prompt and the MCP server need no change. What has to
 * be rebuilt here is everything *below* those attributes.
 *
 * ── Why the hook is on Collection and not on command monitoring ───────────
 *
 * The driver can emit an event per command, which is the obvious place to
 * measure and the wrong one. The whole product is *attribution*: this function
 * issued fourteen queries, that one returned thirty thousand documents. That
 * only works if a query span is created inside the caller's async context, where
 * `AsyncLocalStorage` still knows which function is running. A command event
 * fires later, from the driver's own plumbing, and by then the caller's context
 * is gone — every operation would be measured correctly and parented to nothing,
 * which is the one thing that makes the numbers worth reading.
 *
 * So the hook is `Collection.prototype`, called synchronously by the
 * application, exactly like the `pg` and `mysql2` patches. Mongoose drives the
 * same collection objects underneath its models, so it is covered by this
 * without knowing about it.
 *
 * ── The part that has no analogue in SQL: rows arrive later ───────────────
 *
 * `pg` hands back a result with `rowCount` on it. `find()` hands back a *cursor*
 * and has not talked to the server yet. The document count — the 30 → 30,000
 * signal this product exists for — does not exist at call time and may never
 * exist at all if nobody drains the cursor.
 *
 * So a cursor-returning call opens a span and leaves it open, and the cursor's
 * own consumption methods count what passes through them and close it. The span
 * therefore measures what the application actually experienced: not "how long
 * did the first batch take" but "how long from asking to having the documents",
 * across however many round trips the driver needed.
 *
 * A cursor that is never consumed never emits a span, which is correct rather
 * than a gap: a `find()` nobody iterates sends no query to the server.
 *
 * ── No query plans, for the same reason MySQL has none ────────────────────
 *
 * `explain()` is the highest-value thing this adapter could add — COLLSCAN
 * versus IXSCAN is exactly the "this stopped using an index" finding that names
 * a cause instead of a symptom. It is not here because Mongo can only explain a
 * filter that still has its values in it. The agent drops values at the moment
 * it sees them, by construction, so capturing a plan would mean *retaining*
 * somebody's query values in order to send them back to their own database in a
 * command we composed. That is the same trade refused for MySQL, and it should
 * be refused the same way twice.
 */

import { KIND, startSpan, endSpan, storage, emitSpan, currentSpan } from '../tracer.js'
import { estimateBytes } from './result.js'
import { shapeOf, shapeOfSequence } from './shape.js'
import { captureFrames, relativise } from '../stack.js'

let patched = false

/**
 * Operations that resolve to their result, with what counts as `rows` for each.
 *
 * `rows` means here what it means for every other client in this directory:
 * documents returned for a read, documents affected for a write. pg puts both in
 * `rowCount` and so does this — a `rows` drift that meant one thing on Postgres
 * and another on Mongo would be a chart nobody can read.
 */
const AWAITED = {
  findOne: (r) => (r == null ? 0 : 1),
  insertOne: () => 1,
  insertMany: (r) => num(r?.insertedCount),
  updateOne: (r) => num(r?.modifiedCount ?? r?.matchedCount),
  updateMany: (r) => num(r?.modifiedCount ?? r?.matchedCount),
  replaceOne: (r) => num(r?.modifiedCount ?? r?.matchedCount),
  deleteOne: (r) => num(r?.deletedCount),
  deleteMany: (r) => num(r?.deletedCount),
  findOneAndUpdate: (r) => (r == null ? 0 : 1),
  findOneAndReplace: (r) => (r == null ? 0 : 1),
  findOneAndDelete: (r) => (r == null ? 0 : 1),
  distinct: (r) => (Array.isArray(r) ? r.length : 1),
  bulkWrite: (r) =>
    num(r?.insertedCount) + num(r?.modifiedCount) + num(r?.deletedCount) + num(r?.upsertedCount),
  /*
   * A count returns one number, so one document came back.
   *
   * Reporting the count itself as `rows` would say that counting a
   * million-document collection returned a million documents, and the first
   * collection to grow would look like the regression this product exists to
   * report. The number is the answer to the query, not the size of the answer.
   */
  countDocuments: () => 1,
  estimatedDocumentCount: () => 1,
}

/** Operations that return a cursor: the documents arrive later, or never. */
const CURSOR = new Set(['find', 'aggregate', 'listIndexes', 'listSearchIndexes'])

/**
 * @param {object} mongoModule the application's own `mongodb` module
 * @param {{measureBytes?: boolean}} [options]
 * @returns {boolean} whether anything was patched
 */
export function instrumentMongodb(mongoModule, { measureBytes } = {}) {
  if (patched) return false
  const Collection = mongoModule?.Collection
  if (!Collection?.prototype?.find) return false

  for (const [method, countRows] of Object.entries(AWAITED)) {
    const original = Collection.prototype[method]
    if (typeof original !== 'function') continue
    Collection.prototype[method] = wrapAwaited(original, method, countRows, measureBytes)
  }

  for (const method of CURSOR) {
    const original = Collection.prototype[method]
    if (typeof original !== 'function') continue
    Collection.prototype[method] = wrapCursor(original, method, measureBytes)
  }

  patched = true
  return true
}

/** An operation whose result is in hand when the promise settles. */
function wrapAwaited(original, method, countRows, measureBytes) {
  return function instrumented(...args) {
    const span = begin(this, method, args)
    if (!span) return original.apply(this, args)

    let out
    try {
      out = storage.run(span, () => original.apply(this, args))
    } catch (err) {
      close(span, err)
      throw err
    }

    if (!out || typeof out.then !== 'function') {
      close(span, null)
      return out
    }

    return out.then(
      (result) => {
        try {
          span.attrs.rows = countRows(result)
          if (measureBytes && Array.isArray(result) && result.length) {
            span.attrs.bytes = estimateBytes(result)
          }
        } catch { /* an unmeasured operation, not a failed one */ }
        close(span, null)
        return result
      },
      (err) => {
        close(span, err)
        throw err
      }
    )
  }
}

/**
 * An operation that returns a cursor. The span stays open until the documents
 * have actually been consumed.
 */
function wrapCursor(original, method, measureBytes) {
  return function instrumented(...args) {
    const span = begin(this, method, args)
    if (!span) return original.apply(this, args)

    let cursor
    try {
      cursor = storage.run(span, () => original.apply(this, args))
    } catch (err) {
      close(span, err)
      throw err
    }

    try {
      return cursor && typeof cursor === 'object'
        ? instrumentCursor(cursor, span, measureBytes)
        : cursor
    } catch {
      // A cursor we could not wrap is a cursor we do not measure. Discard the
      // span rather than leave one open forever, and hand back the real cursor.
      return cursor
    }
  }
}

/**
 * Count what the application actually consumes.
 *
 * Every path out of a cursor is wrapped on the instance, never on the cursor
 * classes: an application may hold cursors this agent did not open — from a
 * change stream, from a driver-internal call — and patching the prototype would
 * attach half-initialised state to them.
 */
function instrumentCursor(cursor, span, measureBytes) {
  let counted = 0
  let closed = false
  /*
   * Round trips, which is the cost SQL does not have.
   *
   * A cursor answers from the server in batches: the first 101 documents, then
   * as much as fits in 16MB per `getMore`. So the number of network waits tracks
   * how many *bytes* come back rather than how many documents — measured against
   * a real server, 30,000 small documents is 2 round trips, the same 30,000
   * carrying a 16KB field each is 30, and 30,000 with an explicit
   * `batchSize(100)` is 300.
   *
   * Nothing else in this system can see it. The query returns exactly the
   * documents it always returned, so `rows` does not move and neither does
   * anything downstream of `rows`; only the clock does, and "it got slower" is
   * the finding that invites a shrug.
   *
   * `bufferedCount()` is public API, and it is exactly the distinction needed:
   * an empty buffer means the next `next()` must go to the server, a non-empty
   * one means it will be served from what the last round trip already brought
   * back. Counting this way needs nothing from the driver's internals and no
   * command monitoring.
   */
  let roundTrips = 0
  /*
   * Set while `toArray` is running, because `toArray` is not a peer of the
   * document-by-document path — it is built on top of it and then goes around
   * it.
   *
   * Its loop is `for await (const doc of this)`, so it drives the same `next`
   * the counter below hooks. But after each `next` it drains the rest of the
   * batch with `readBufferedDocuments()`, which `next` never sees. Counting the
   * base path during a `toArray` would therefore report roughly one document per
   * *batch* — a query returning thirty thousand documents would be measured as
   * returning a few dozen, and the 30 → 30,000 signal this product exists to
   * raise would be the number it got most wrong.
   *
   * It also reaches `close()` inside the iterator's `finally`, before its own
   * promise resolves. So while it runs, it owns both the count and the ending.
   */
  let toArrayOwns = false

  const finish = (err) => {
    if (closed || toArrayOwns) return
    closed = true
    try {
      span.attrs.rows = counted
      // Always at least one: reaching a cursor's end means the server was asked
      // at least once, even when it answered with nothing.
      span.attrs.roundTrips = Math.max(roundTrips, 1)
    } catch { /* nothing here may throw at somebody's await */ }
    close(span, err)
  }

  const wrap = (name, handler) => {
    const original = cursor[name]
    if (typeof original !== 'function') return
    cursor[name] = function (...args) {
      return handler(original, this, args)
    }
  }

  wrap('toArray', (original, self, args) => {
    toArrayOwns = true
    const release = () => { toArrayOwns = false }
    return original.apply(self, args).then(
      (docs) => {
        release()
        counted = Array.isArray(docs) ? docs.length : 0
        if (measureBytes && counted) {
          try { span.attrs.bytes = estimateBytes(docs) } catch { /* not worth a throw */ }
        }
        finish(null)
        return docs
      },
      (err) => { release(); finish(err); throw err }
    )
  })

  /*
   * `next` is what everything else is made of: `for await`, `forEach`, and every
   * hand-rolled loop all funnel through it one document at a time. Counting here
   * therefore covers all of them without wrapping any of them — and `forEach`
   * must not be wrapped as well, or every document it visits would be counted
   * twice.
   *
   * It is also where the end of a cursor becomes visible: the driver signals
   * exhaustion by resolving `null`.
   */
  for (const name of ['next', 'tryNext']) {
    wrap(name, (original, self, args) => {
      // Read *before* the call, because afterwards the buffer holds the batch
      // this call fetched and the answer is the opposite one.
      let wasEmpty = true
      try {
        wasEmpty = typeof self.bufferedCount !== 'function' || self.bufferedCount() === 0
      } catch { /* a cursor that cannot say is assumed to have gone to the server */ }

      return original.apply(self, args).then(
        (doc) => {
          /*
           * Counted on the way out rather than on the way in, and only when a
           * document actually came back.
           *
           * The last `next` of every cursor finds an empty buffer and returns
           * null — usually without asking the server anything, because the batch
           * that emptied the buffer already said the cursor was finished.
           * Counting on the way in would add a phantom round trip to every
           * cursor, which on a single-batch read is a 2× overstatement of the
           * number this signal exists to report.
           */
          if (doc == null) finish(null)
          else {
            if (wasEmpty) roundTrips += 1
            counted += 1
          }
          return doc
        },
        (err) => {
          if (wasEmpty) roundTrips += 1 // it failed, but it did go and ask
          finish(err)
          throw err
        }
      )
    })
  }

  /*
   * An explicit close ends the measurement wherever the caller stopped reading.
   */
  wrap('close', (original, self, args) => {
    finish(null)
    return original.apply(self, args)
  })

  /*
   * Iteration is where a cursor normally ends, and it does not end through any
   * of the hooks above.
   *
   * A `for await` that runs to completion never sees `next()` return null: the
   * driver's iterator checks whether the cursor is dead and its buffer empty and
   * returns *before* asking again. It then skips its own `close()` because
   * exhaustion already marked the cursor closed. So the two signals this used to
   * rely on — a null document, an explicit close — both fail to fire on the most
   * ordinary path there is, and every fully-drained loop reported nothing at all.
   *
   * The iterator protocol has the ending in it: `next()` resolving `done`, or
   * `return()` when the caller breaks out early. Wrapping the protocol rather
   * than guessing from the cursor's internal state covers both, and covers
   * `forEach` and `toArray` too, since the driver builds both out of this.
   */
  const iterate = cursor[Symbol.asyncIterator]
  if (typeof iterate === 'function') {
    cursor[Symbol.asyncIterator] = function instrumented(...args) {
      const inner = iterate.apply(this, args)
      return {
        [Symbol.asyncIterator]() { return this },
        async next(...a) {
          const step = await inner.next(...a)
          if (step?.done) finish(null)
          return step
        },
        async return(...a) {
          // The caller broke out of the loop.
          finish(null)
          return inner.return ? inner.return(...a) : { done: true, value: undefined }
        },
        async throw(...a) {
          finish(a[0] instanceof Error ? a[0] : null)
          if (inner.throw) return inner.throw(...a)
          throw a[0]
        },
      }
    }
  }

  return cursor
}

/**
 * Open a span for one collection operation, or return null if it cannot be
 * identified — measuring is optional, and running the application is not.
 */
/**
 * Marks a span this adapter opened, so it can recognise its own re-entry.
 */
const OURS = Symbol('sixty.mongodb.span')

function begin(collection, method, args) {
  try {
    /*
     * One application call is one operation, however many collection methods the
     * driver uses to serve it.
     *
     * Three of them delegate: `findOne` runs a `find`, `insertMany` runs a
     * `bulkWrite`, and `countDocuments` runs an `aggregate`. Patching the
     * prototype catches both halves, so without this every `findOne` in the
     * application — usually the most common read there is — would report as two
     * database calls. The consequences are not cosmetic: the enclosing function's
     * fanout doubles, which is the N+1 signal, so the product would manufacture
     * the exact finding it exists to report. The feed would also fill with
     * `find:` and `bulkWrite:` operations that appear nowhere in the source.
     *
     * The guard is the span context rather than a flag, because the delegation
     * happens across `await` boundaries where a synchronous flag would already
     * have been cleared. AsyncLocalStorage follows the call into the driver and
     * out again, which is exactly the reach required.
     *
     * It cannot suppress a *caller's* nested query: a `find` inside the body of a
     * `for await` over another cursor runs in the caller's own context, not
     * inside the dispatch this wraps.
     */
    const active = currentSpan()
    if (active && active[OURS]) return null

    const name = collectionName(collection)
    const identity = `${method} ${name} ${shapeArgs(method, args)}`.trim()
    const span = startSpan({
      kind: KIND.DB,
      name: `${method}:${name}`,
      // One round trip unless a cursor proves otherwise, so the per-call average
      // is comparable across every operation rather than existing only on reads
      // that happen to be cursors.
      attrs: { normalizedSql: identity, roundTrips: 1 },
    })
    span[OURS] = true
    const frames = relativise(captureFrames(identity))
    if (frames) span.attrs.frames = frames
    return span
  } catch {
    return null
  }
}

/**
 * The query's structure, with none of its data. See ./shape.js — values have no
 * path into this string.
 */
function shapeArgs(method, args) {
  // An aggregation pipeline is an ordered structure whose stages differ from
  // each other, so every stage counts. Everything else is a filter and a set of
  // options, where a list is data.
  if (method === 'aggregate') {
    const pipeline = shapeOfSequence(args[0])
    const options = shapeOf(args[1])
    return options ? `${pipeline} ${options}` : pipeline
  }

  const parts = []
  for (const arg of args) {
    const shape = shapeOf(arg)
    if (shape) parts.push(`{${shape}}`)
  }
  return parts.join(' ')
}

/**
 * The collection this ran against.
 *
 * `collectionName` is the public accessor and is what a person recognises in the
 * feed. Its internals have moved between driver majors, so a failure to read it
 * degrades to an unnamed operation rather than to a failed query.
 */
function collectionName(collection) {
  const name = collection?.collectionName
  return typeof name === 'string' && name ? name : 'collection'
}

/** End a span and hand it over. Never throws — see the note in prisma.js. */
function close(span, err) {
  try {
    endSpan(span, err)
    emitSpan(span)
  } catch {
    /* an unmeasured operation, not a failed one */
  }
}

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0)

/** Undo patching. Exported for tests. */
export function resetMongodbInstrumentation() {
  patched = false
}
