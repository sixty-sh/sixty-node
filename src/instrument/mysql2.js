/**
 * mysql2 instrumentation.
 *
 * Patches Connection.prototype.query and .execute, which is the whole surface:
 * `Pool.query` resolves a connection and calls the same method, `PoolConnection`
 * extends `Connection`, and `mysql2/promise` is a thin wrapper that calls the
 * core connection with a callback. One pair of patches therefore covers pools,
 * direct connections, prepared statements and both API styles.
 *
 * What we capture is the same set pg gives us — rows, fields, bytes — because
 * the signals downstream are defined on those attributes and nothing in the
 * detector, the feed or the MCP server knows which database produced them.
 *
 * ── The two places MySQL is not Postgres ──────────────────────────────────
 *
 * 1. Literals are lexed with the MySQL rules. Reading MySQL with the Postgres
 *    ones transmits customer data: `"alice@example.com"` is a quoted identifier
 *    in Postgres and a string in MySQL. See normalizeSql's dialect note.
 *
 * 2. No EXPLAIN. The pg adapter asks for EXPLAIN (GENERIC_PLAN), which plans a
 *    parameterised statement *without binding a value* — that is what makes it
 *    safe to run inside somebody's production database. MySQL has no equivalent:
 *    EXPLAIN there wants real parameters, and supplying them would mean sending
 *    the customer's own data back to their database in a statement we composed.
 *    Refused.
 *
 *    The conclusion is still reachable without it. `performance_schema` keeps
 *    per-statement counters against digests the server itself normalized, so
 *    "this examines ten thousand rows to return one, without an index" arrives
 *    with no value ever passing through us — see ./mysql-stats.js, which reports
 *    it as the same `plan` finding Postgres produces.
 *
 * Never transmits SQL text or parameter values — only the normalized shape.
 */

import { AsyncResource } from 'node:async_hooks'
import { KIND, startSpan, endSpan, storage, emitSpan } from '../tracer.js'
import { normalizeSql, sqlOperationName } from '../fingerprint.js'
import { markDriverInstrumented } from '@sixty-sh/core/shared'
import { estimateBytes } from './result.js'
import { rememberStatement, startDigestPolling } from './mysql-stats.js'
import { captureFrames, relativise } from '../stack.js'

let patched = false

/*
 * Re-entrancy guard.
 *
 * `query` and `execute` are independent paths in mysql2 today — `execute` goes
 * through the prepared-statement command rather than calling `query` — so both
 * must be patched or the prepared path reports nothing. If a future version ever
 * routes one through the other, though, both patches would fire for one
 * statement and every prepared query in the application would count twice: the
 * fanout of the function above it doubles, and an N+1 that is not there gets
 * reported. That is the same failure the pg adapter's EXPLAIN note describes,
 * and it is silent, so it is guarded rather than assumed away.
 *
 * A plain boolean is enough because the window it covers is synchronous: the
 * driver's dispatch returns before anything is awaited, so two concurrent
 * queries can never be inside it at once.
 */
let dispatching = false

/**
 * @param {object} mysqlModule the application's own `mysql2` module
 * @param {{measureBytes?: boolean}} [options]
 * @returns {boolean} whether anything was patched
 */
export function instrumentMysql2(
  mysqlModule,
  { measureBytes, digestStats = true, digestIntervalMs, onWarn } = {}
) {
  if (patched) return false
  const Connection = mysqlModule?.Connection
  if (!Connection?.prototype?.query) return false

  // `execute` is the prepared-statement path and is what most ORMs on mysql2
  // actually call. Instrumenting only `query` would report a fraction of the
  // traffic and look like an application that barely touches its database.
  for (const method of ['query', 'execute']) {
    const original = Connection.prototype[method]
    if (typeof original !== 'function') continue
    Connection.prototype[method] = wrap(original, measureBytes)
  }

  /*
   * Restore the caller's async context across the pool's wait queue.
   *
   * `pool.query` calls `pool.getConnection(cb)`, and a saturated pool queues that
   * callback and runs it later from whichever *other* request released a
   * connection — in that request's async context, not the caller's. So the query
   * that follows is credited to a stranger's span, or to none at all, and
   * attribution is the whole product.
   *
   * It only happens once connections are contended, which is to say never in
   * development and reliably in production. Measured against a real MySQL, 120
   * calls at concurrency 40 through a five-connection pool: 8% attributed
   * correctly before this, 100% after. The identical defect and the identical
   * fix apply to node-postgres — see restorePoolContext in ./pg.js — and not to
   * MongoDB, whose driver awaits its pool rather than queueing callbacks.
   */
  for (const owner of [mysqlModule.Pool, mysqlModule.PoolCluster, mysqlModule.PoolNamespace]) {
    restorePoolContext(owner)
  }

  /*
   * Ask MySQL what it did to answer — see ./mysql-stats.js.
   *
   * The statement runs on one of the connections the application is already
   * using, and through the *unpatched* method — so the agent's own bookkeeping is
   * never measured and never credited to the caller's fanout. That is the same
   * trap the pg adapter documents around EXPLAIN.
   */
  if (digestStats) {
    startDigestPolling(digestRunner, { intervalMs: digestIntervalMs, onWarn })
  }

  markDriverInstrumented('mysql')
  patched = true
  return true
}

/*
 * Somewhere to run the digest poll: a few of the connections the application
 * most recently used.
 *
 * A handful rather than one, because one is exactly as fragile as it sounds. The
 * single most-recent connection is routinely the one that just got closed, or
 * returned to a pool that then destroyed it, or — in an application with two
 * pools against two different servers — the one belonging to the other database.
 * Each of those turns every poll into an error, and three consecutive errors
 * retire the feature for the life of the process, so a momentary blip would cost
 * a customer their index diagnostics until the next deploy.
 *
 * Connections rather than a pool handle because this adapter never sees a pool:
 * it patches the connection prototype, which is the one thing every path goes
 * through. Holding a few keeps those objects reachable, which is a bounded cost
 * — and the alternative is asking the application for a second database
 * credential, which is a much larger one.
 */
const MAX_TRACKED_CONNECTIONS = 4
const recent = []

function rememberConnection(connection, original) {
  const existing = recent.findIndex((c) => c.connection === connection)
  if (existing !== -1) recent.splice(existing, 1)
  recent.unshift({ connection, original })
  if (recent.length > MAX_TRACKED_CONNECTIONS) recent.length = MAX_TRACKED_CONNECTIONS
}

/**
 * A runner that tries each remembered connection until one answers.
 *
 * A connection that fails is dropped rather than retried forever: the pool that
 * owned it has moved on, and so should this.
 */
function digestRunner() {
  if (!recent.length) return null
  return async (sql) => {
    let lastError = null
    for (const entry of [...recent]) {
      try {
        return await new Promise((resolve, reject) => {
          entry.original.call(entry.connection, sql, (err, rows) =>
            err ? reject(err) : resolve(rows)
          )
        })
      } catch (err) {
        lastError = err
        // Only a broken connection is worth forgetting. A permission error is a
        // property of the credential and would be identical on every one of them.
        if (isConnectionError(err)) {
          const i = recent.indexOf(entry)
          if (i !== -1) recent.splice(i, 1)
          continue
        }
        throw err
      }
    }
    throw lastError || new Error('no usable connection')
  }
}

const CONNECTION_ERRORS = new Set([
  'PROTOCOL_CONNECTION_LOST', 'ECONNRESET', 'EPIPE', 'ECONNREFUSED', 'ETIMEDOUT',
  'ER_SERVER_SHUTDOWN', 'POOL_CLOSED', 'POOL_ENQUEUELIMIT',
])
const isConnectionError = (err) =>
  CONNECTION_ERRORS.has(err?.code) || /closed|destroyed|ended/i.test(err?.message || '')

function wrap(original, measureBytes) {
  return function instrumented(config, values, callback) {
    // mysql2 accepts a string, or an options object carrying `.sql`. Anything
    // else is not a statement we can identify, and an unidentifiable db span is
    // worse than none — see the note about orphan spans in the pg adapter.
    const text = typeof config === 'string' ? config : config?.sql
    if (typeof text !== 'string' || dispatching) return original.apply(this, arguments)

    /*
     * Everything the agent does around the call is optional; the call is not.
     *
     * Normalizing, naming and capturing frames all run inside the application's
     * request path, so a bug in any of them would surface as the query failing —
     * an agent turning a working query into an exception is a far worse outcome
     * than an unmeasured query. If setup cannot complete, the statement runs
     * untouched and unmeasured.
     */
    rememberConnection(this, original)

    let span
    try {
      const normalized = normalizeSql(text, 'mysql')
      // Only statements this process runs are ever looked up in the digest
      // table: a shared server carries digests for every application connected
      // to it, and none of the others are ours to measure.
      rememberStatement(normalized)
      span = startSpan({
        kind: KIND.DB,
        name: sqlOperationName(normalized),
        attrs: { normalizedSql: normalized },
      })
      // Once per distinct query: the call site is a property of the statement,
      // not of the call.
      const frames = relativise(captureFrames(normalized))
      if (frames) span.attrs.frames = frames
    } catch {
      return original.apply(this, arguments)
    }

    let finished = false
    const finish = (err, rows, fields) => {
      if (finished) return // a driver that both calls back and emits must not double-count
      finished = true
      try {
        record(span, rows, fields, measureBytes)
        endSpan(span, err)
        emitSpan(span)
      } catch {
        // Same bargain on the way out, and it matters more here: this runs
        // between the driver's answer and the caller's continuation, so throwing
        // would convert a successful query into a failed one.
      }
    }

    // --- callback style, which the promise wrapper also uses
    if (typeof values === 'function' || typeof callback === 'function') {
      const cb = typeof values === 'function' ? values : callback
      const wrapped = function (err, rows, fields) {
        finish(err, rows, fields)
        return cb.apply(this, arguments)
      }
      const args = typeof values === 'function' ? [config, wrapped] : [config, values, wrapped]
      dispatching = true
      try {
        return storage.run(span, () => original.apply(this, args))
      } finally {
        dispatching = false
      }
    }

    /*
     * --- streaming style: `conn.query(sql)` with no callback returns a Query
     * emitter the caller subscribes to.
     *
     * Rare, but the rows arrive one event at a time and are never handed over as
     * an array, so a driver-level hook is the only place the count exists at all.
     * Counting them here is what keeps a streamed query from reporting as a
     * query that returned nothing.
     */
    let out
    try {
      dispatching = true
      out = storage.run(span, () => original.apply(this, arguments))
    } catch (err) {
      finish(err, null, null)
      throw err
    } finally {
      dispatching = false
    }

    if (out && typeof out.on === 'function') {
      let streamed = 0
      let fields = null
      out.on('fields', (f) => { fields = f })
      out.on('result', () => { streamed += 1 })
      out.on('error', (err) => finish(err, null, fields))
      out.on('end', () => {
        if (finished) return
        finished = true
        try {
          span.attrs.rows = streamed
          if (Array.isArray(fields)) span.attrs.fields = fields.length
          endSpan(span, null)
          emitSpan(span)
        } catch { /* an unmeasured stream, not a failed one */ }
      })
      return out
    }

    finish(null, null, null)
    return out
  }
}

/**
 * Read the signals off a mysql2 result.
 *
 * The result is either an array of rows (a SELECT), an OkPacket (a write), or —
 * with `multipleStatements` on — an array of those. `rowCount` in pg counts
 * rows affected for a write and rows returned for a read, and this mirrors that
 * deliberately: the two databases must put the same meaning in the same field or
 * a `rows` drift means one thing on Postgres and another on MySQL.
 */
function record(span, rows, fields, measureBytes) {
  if (rows == null) return

  if (Array.isArray(rows)) {
    // multipleStatements: an array of result sets rather than of rows. Summing
    // is what keeps `rows` meaning "rows this statement produced" instead of
    // "how many result sets came back".
    if (rows.length > 0 && (Array.isArray(rows[0]) || isOkPacket(rows[0]))) {
      let total = 0
      for (const set of rows) {
        if (Array.isArray(set)) total += set.length
        else if (isOkPacket(set)) total += set.affectedRows
      }
      span.attrs.rows = total
      return
    }

    span.attrs.rows = rows.length
    if (Array.isArray(fields)) span.attrs.fields = fields.length
    if (measureBytes && rows.length) span.attrs.bytes = estimateBytes(rows)
    return
  }

  if (isOkPacket(rows)) span.attrs.rows = rows.affectedRows
}

const isOkPacket = (v) =>
  Boolean(v) && typeof v === 'object' && typeof v.affectedRows === 'number'

/**
 * Bind the connection-acquisition callback to the context it was created in.
 *
 * `AsyncResource.bind` captures the async context at creation — inside the
 * caller's span — and restores it wherever the pool eventually runs the
 * callback. Nothing else changes: same callback, same arguments, same order.
 */
function restorePoolContext(owner) {
  const original = owner?.prototype?.getConnection
  if (typeof original !== 'function') return

  owner.prototype.getConnection = function getConnection(...args) {
    const last = args.length - 1
    if (typeof args[last] !== 'function') return original.apply(this, args)
    args[last] = AsyncResource.bind(args[last])
    return original.apply(this, args)
  }
}

/** Undo patching. Exported for tests. */
export function resetMysql2Instrumentation() {
  patched = false
}
