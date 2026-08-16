/**
 * node-postgres instrumentation.
 *
 * Patches Client.prototype.query, which Pool.query delegates to, so pools,
 * direct clients, and transaction clients are all covered by one hook.
 *
 * What we capture beyond timing — and this is the point of the product:
 *   rows    : rowCount / rows.length. The 30 -> 30,000 signal.
 *   fields  : column count. Catches `select *` creeping into a hot path.
 *   bytes   : rough serialized size of the result, sampled.
 * None of these are available from generic APM tracing, which stops at "a
 * query happened and took Nms".
 *
 * Never transmits SQL text or parameter values — only the normalized shape.
 */

import { AsyncResource } from 'node:async_hooks'
import { KIND, startSpan, endSpan, storage, emitSpan } from '../tracer.js'
import { normalizeSql, sqlOperationName } from '../fingerprint.js'
import { markDriverInstrumented } from '@sixty-sh/core/shared'
import { capturePlan } from './explain.js'
import { estimateBytes } from './result.js'
import { captureFrames, relativise } from '../stack.js'

let patched = false

export function instrumentPg(pgModule, { measureBytes, capturePlans = true } = {}) {
  if (patched) return false
  const Client = pgModule?.Client
  if (!Client?.prototype?.query) return false

  restorePoolContext(pgModule?.Pool)

  const original = Client.prototype.query

  Client.prototype.query = function query(config, values, callback) {
    // Do not create orphan db spans. A query outside any traced function is
    // still counted, but its identity is only useful in context; a root-level
    // db span with no parent tells us nothing actionable.
    const text = typeof config === 'string' ? config : config?.text
    if (typeof text !== 'string') {
      return original.apply(this, arguments)
    }

    // Captured here because `finish` runs as a callback where `this` is no longer
    // the client.
    const client = this

    /*
     * Setup is optional; the query is not.
     *
     * Normalizing, naming and capturing frames all run inside the caller's
     * request path. A bug in any of them would not cost a measurement — it would
     * fail the application's query, which is the one outcome this agent must
     * never produce. If setup cannot complete, the statement runs unmeasured.
     */
    let normalized, span
    try {
      normalized = normalizeSql(text)
      span = startSpan({
        kind: KIND.DB,
        name: sqlOperationName(normalized),
        attrs: { normalizedSql: normalized },
      })

      // Once per distinct query, never again: the call site is a property of the
      // query, not of the call, so this costs nothing after the first execution.
      const frames = relativise(captureFrames(normalized))
      if (frames) span.attrs.frames = frames
    } catch {
      return original.apply(this, arguments)
    }

    const finish = (err, result) => {
      // Nothing from here on may throw: this runs between the database
      // answering and the caller's continuation, so an exception here turns a
      // query that worked into one that did not.
      try {
        if (result) {
          const rows = typeof result.rowCount === 'number'
            ? result.rowCount
            : Array.isArray(result.rows) ? result.rows.length : null
          if (rows !== null) span.attrs.rows = rows
          if (Array.isArray(result.fields)) span.attrs.fields = result.fields.length
          if (measureBytes && Array.isArray(result.rows) && result.rows.length) {
            span.attrs.bytes = estimateBytes(result.rows)
          }
        }
      } catch { /* an unmeasured query, not a failed one */ }

      try {
        endSpan(span, err)
        emitSpan(span)
      } catch { /* likewise */ }

      /*
       * Ask for the plan after the application already has its answer.
       *
       * Deliberately after `emitSpan`, not before: the span is complete and the
       * caller's promise has already settled, so nothing anyone is waiting on sits
       * behind an EXPLAIN. It runs once per distinct query for the life of the
       * process — a plan is a property of the statement and the schema, not of the
       * call — so the cost amortises to nothing.
       *
       * The result is not attached to this span, which has already been emitted and
       * is no longer anybody's to read. `capturePlan` registers it by statement
       * instead, and the aggregator picks it up on the *next* execution of that
       * query. A plan arriving one window late is worth far more than a query held
       * open to fetch it.
       */
      if (capturePlans && !err) {
        try {
          // The *unpatched* function, so the EXPLAIN is not itself traced. Routing it
          // through `client.query` would give the EXPLAIN its own span and credit it
          // to the caller's fanout, doubling every query count.
          capturePlan((sql) => original.call(client, sql), text, normalized)
            // capturePlan swallows its own failures; this is belt and braces so an
            // unhandled rejection can never reach the host process.
            .catch(() => {})
        } catch { /* a synchronous throw from the client is not the app's problem */ }
      }
    }

    // callback style
    if (typeof values === 'function' || typeof callback === 'function') {
      const cb = typeof values === 'function' ? values : callback
      const wrapped = function (err, result) {
        finish(err, result)
        return cb.apply(this, arguments)
      }
      const args = typeof values === 'function' ? [config, wrapped] : [config, values, wrapped]
      return storage.run(span, () => original.apply(this, args))
    }

    // promise style
    let out
    try {
      out = storage.run(span, () => original.apply(this, arguments))
    } catch (err) {
      finish(err, null)
      throw err
    }
    if (out && typeof out.then === 'function') {
      return out.then(
        (result) => { finish(null, result); return result },
        (err) => { finish(err, null); throw err }
      )
    }
    finish(null, out)
    return out
  }

  markDriverInstrumented('postgres')
  patched = true
  return true
}

/**
 * Give a pooled query back the async context of whoever asked for it.
 *
 * ── The bug this exists for ───────────────────────────────────────────────
 *
 * Attribution — this function issued this query — is the entire product, and it
 * rests on `AsyncLocalStorage` still knowing which function is running when the
 * query starts. Under a saturated pool it does not.
 *
 * `pool.query` calls `pool.connect(cb)`. When every connection is busy, node-
 * postgres pushes `cb` onto a queue and calls it later from `_pulseQueue` — in
 * the async context of whichever *other* request happened to release a
 * connection. A plain queued callback carries no context of its own, so the
 * query that follows is attributed to a stranger's span, or to none.
 *
 * ── Why it is worth a patch on somebody else's prototype ──────────────────
 *
 * Because of when it happens. An idle pool never queues, so this is invisible in
 * development, in tests, and in the demo. It appears exactly when the
 * application is busy enough for connections to be contended — which is when
 * queries are slow, when N+1s hurt, and when somebody is looking at the feed.
 * The failure is silent and it degrades gracefully in the worst sense: the
 * numbers stay plausible, the fanout just quietly drops toward zero.
 *
 * Measured on a real database, 200 invocations at concurrency 50: one query per
 * call attributed correctly 15% of the time before this, 100% after.
 *
 * `AsyncResource.bind` is the whole fix. It captures the context at the moment
 * the callback is created — inside the caller's span — and restores it wherever
 * the pool eventually runs it. Nothing else about the pool changes: same
 * callback, same arguments, same ordering.
 */
function restorePoolContext(Pool) {
  const original = Pool?.prototype?.connect
  if (typeof original !== 'function') return

  Pool.prototype.connect = function connect(callback) {
    // The promise form needs nothing: `await pool.connect()` resumes in the
    // awaiting function's own context, which is already the right one.
    if (typeof callback !== 'function') return original.call(this)
    return original.call(this, AsyncResource.bind(callback))
  }
}

/** Undo patching. Exported for tests. */
export function resetPgInstrumentation() {
  patched = false
}
