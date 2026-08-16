/**
 * postgres.js (porsager) instrumentation.
 *
 * The second Postgres client, and the reason this file exists: an application
 * built on it installs the agent, sees HTTP and function spans with no queries
 * underneath them, and reads as an app that does not touch its database. That
 * looks like the product not working, and it is the most common way an install
 * fails silently.
 *
 * ── Where the hook goes ───────────────────────────────────────────────────
 *
 * There is no client prototype to patch here — `postgres(url)` returns a tagged
 * template function, and a template call goes to the function itself. What it
 * builds is a `Query`, and every path that runs one (`await`, `.execute()`,
 * `.forEach()`, the cursor) funnels through `Query.prototype.handle`. One patch
 * on that covers every call style, plus the handles handed to `sql.begin` for a
 * transaction and to `sql.reserve` — those are different closures sharing one
 * class, so they are instrumented the moment the class is.
 *
 * Reaching the class needs an instance, because the module does not export it.
 * Building a query does not run it — postgres.js is lazy until something asks
 * for the result — so an empty template is a safe probe.
 *
 * ── Why the SQL here is safer than anywhere else in the agent ─────────────
 *
 * Everywhere else we take a finished statement and strip literals back out of
 * it. Here the values were never in the string: a tagged template arrives as its
 * static fragments plus a separate argument list, so joining the fragments with
 * `?` produces the normalized shape *by construction*. There is no lexer to get
 * wrong and no literal to miss. `sql.unsafe()` is the exception — that really is
 * a string the caller assembled — and it goes through the normalizer.
 */

import { KIND, startSpan, endSpan, storage, emitSpan } from '../tracer.js'
import { normalizeSql, sqlOperationName } from '../fingerprint.js'
import { markDriverInstrumented } from '@sixty-sh/core/shared'
import { capturePlan } from './explain.js'
import { estimateBytes } from './result.js'
import { captureFrames, relativise } from '../stack.js'

let patched = false

/** Marks a statement the agent itself issued, so it is never measured. */
const SKIP = Symbol.for('sixty.skip')

/**
 * @param {Function} sql a handle returned by `postgres(...)`
 * @param {{measureBytes?: boolean, capturePlans?: boolean}} [options]
 * @returns {boolean} whether anything was patched
 */
export function instrumentPostgresJs(sql, { measureBytes, capturePlans = true } = {}) {
  if (patched) return false
  if (typeof sql !== 'function') return false

  const Query = reachQueryClass(sql)
  if (typeof Query?.prototype?.handle !== 'function') return false

  const original = Query.prototype.handle

  Query.prototype.handle = function handle() {
    // `handle` is idempotent by design — every entry point calls it and only the
    // first does anything. Measuring on later calls would report one statement
    // as several.
    if (this.executed || this[SKIP]) return original.apply(this, arguments)

    // Setup is optional; the query is not. A failure anywhere in here leaves the
    // statement to run untouched rather than turning it into an exception.
    let span, tagged, args, raw, normalized
    try {
      tagged = this.tagged
      args = Array.isArray(this.args) ? this.args : []
      raw = tagged
        ? this.strings.join('?')
        : String((Array.isArray(this.strings) ? this.strings[0] : this.strings) ?? '')
      if (!raw || isCatalogQuery(raw)) return original.apply(this, arguments)

      normalized = normalizeSql(raw)
      span = startSpan({
        kind: KIND.DB,
        name: sqlOperationName(normalized),
        attrs: { normalizedSql: normalized },
      })
      const frames = relativise(captureFrames(normalized))
      if (frames) span.attrs.frames = frames
    } catch {
      return original.apply(this, arguments)
    }

    const strings = this.strings
    let settled = false
    const finish = (err, result) => {
      if (settled) return
      settled = true

      /*
       * From here to the end of this function, nothing may throw.
       *
       * This runs between the driver delivering the result and the caller's
       * `await` resuming. An exception raised here does not lose a measurement —
       * it fails a query that already succeeded, inside code the application
       * never wrote.
       */
      try {
        if (result) {
          // `count` is what the server reported: rows returned for a read, rows
          // affected for a write. The same meaning pg puts in `rowCount`, which
          // is what lets one `rows` drift mean one thing across clients.
          const count = typeof result.count === 'number' ? result.count : null
          const rows = count ?? (Array.isArray(result) ? result.length : null)
          if (rows !== null) span.attrs.rows = rows
          if (Array.isArray(result.columns)) span.attrs.fields = result.columns.length
          if (measureBytes && Array.isArray(result) && result.length) {
            span.attrs.bytes = estimateBytes(result)
          }
        }
      } catch { /* an unmeasured query, not a failed one */ }

      try {
        endSpan(span, err)
        emitSpan(span)
      } catch { /* likewise */ }

      if (capturePlans && !err) {
        try {
          // `raw`, not `normalized`: EXPLAIN has to plan a statement Postgres
          // can parse, and the fingerprint's `?` placeholders are not that.
          capturePlan(explainRunner(sql), explainable(tagged, strings, args, raw), normalized)
            .catch(() => {})
        } catch { /* the plan is a bonus and never a cost */ }
      }
    }

    /*
     * Settlement is observed by wrapping the query's own resolve/reject rather
     * than by subscribing to it as a promise.
     *
     * Subscribing would work: a Query is a Promise subclass, and `.then` on one
     * builds the derived promise from `Symbol.species`, which postgres.js
     * declares as plain `Promise` precisely so that a Query is never constructed
     * with a promise executor it cannot understand. Take that one line away and
     * every `.then` in here would call `new Query(executor)` — whose real
     * signature is `(strings, args, handler, …)` — and throw inside somebody's
     * query. That is a lot of weight for a dependency's static getter to carry.
     *
     * These two properties are where the driver delivers the outcome — the
     * connection calls `query.resolve(result)` — so wrapping them reads the
     * result at its source, depends on nothing about promise subclassing, and
     * allocates nothing per query. Whatever the cursor path reassigned is
     * already in place by the time `handle` runs, so this wraps the current pair
     * rather than the original.
     */
    const settleOk = typeof this.resolve === 'function' ? this.resolve : null
    const settleErr = typeof this.reject === 'function' ? this.reject : null
    if (settleOk) {
      this.resolve = (result) => { finish(null, result); return settleOk(result) }
    }
    if (settleErr) {
      this.reject = (err) => { finish(err, null); return settleErr(err) }
    }

    return storage.run(span, () => original.apply(this, arguments))
  }

  markDriverInstrumented('postgres')
  patched = true
  return true
}

/**
 * Statements about the database's own catalogs rather than the application's
 * data.
 *
 * postgres.js issues one of these itself, on every connection, before the
 * application has asked for anything: it reads `pg_catalog.pg_type` to learn the
 * array type OIDs it needs in order to decode results. Measured like any other
 * query, it becomes an operation in the feed — with no source location, because
 * no line of the customer's code produced it, and a name nobody recognises.
 *
 * The feed is the entire product, so an entry no reader can act on is not a
 * harmless extra: it is the first thing they see in a brand new install.
 *
 * Deliberately narrow. Only the two schemas Postgres reserves for itself count,
 * so a table merely *named* something like a catalog is unaffected, and this is
 * scoped to the one adapter whose driver does this rather than applied to every
 * client on principle.
 */
function isCatalogQuery(sql) {
  return /\b(pg_catalog|information_schema)\./i.test(sql)
}

/**
 * The class behind a handle, reached through an instance because the module
 * does not export it. `sql``` builds a Query and runs nothing.
 */
function reachQueryClass(sql) {
  try {
    const probe = sql``
    return Object.getPrototypeOf(probe)?.constructor
  } catch {
    return null
  }
}

/**
 * The statement in a form EXPLAIN can plan: parameters as `$1`, `$2`, … rather
 * than the `?` the fingerprint uses. A tagged template never held its values, so
 * this reassembles the shape rather than removing anything.
 */
function explainable(tagged, strings, args, raw) {
  if (!tagged) return raw
  let out = ''
  for (let i = 0; i < strings.length; i++) {
    out += strings[i]
    if (i < args.length) out += `$${i + 1}`
  }
  return out
}

/**
 * Runs the EXPLAIN, marked so the patch above ignores it.
 *
 * Without the mark the plan query would be measured like any other, credited to
 * whatever function was running, and would double the fanout of the code that
 * happened to issue the first execution of a statement — the same trap the pg
 * adapter documents.
 *
 * `capturePlan` expects a pg-shaped result, so the rows are wrapped.
 */
function explainRunner(sql) {
  return (text) => {
    const q = sql.unsafe(text)
    q[SKIP] = true
    return Promise.resolve(q).then((rows) => ({ rows }))
  }
}

/** Undo patching. Exported for tests. */
export function resetPostgresJsInstrumentation() {
  patched = false
}
