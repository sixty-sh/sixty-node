/**
 * Prisma instrumentation.
 *
 * Where Prisma's SQL actually runs depends on the major version, and this adapter
 * has to be right in both worlds:
 *
 *   Prisma ≤ 6   a Rust query engine owns the connection. No patch in this
 *                directory can see those queries, so without this file an
 *                application on Prisma installs the agent and reports HTTP and
 *                function spans with nothing underneath them — which reads as a
 *                broken agent rather than a missing adapter.
 *
 *   Prisma 7+    engine-managed connections are gone; a client is built on a
 *                driver adapter, so `user.findMany` runs its SQL through `pg`,
 *                which this agent already instruments. Measuring here as well
 *                would describe one query twice — see usesInstrumentedDriver,
 *                which is what decides whether this layer speaks at all.
 *
 * ── Why this one returns a client instead of patching one ─────────────────
 *
 * `$extends` is Prisma's supported interception point and it is immutable by
 * design: it returns a new client and leaves the original alone. So unlike every
 * other adapter here, this one cannot be installed behind the application's
 * back — the app has to use what it hands back:
 *
 *   export const prisma = instrumentPrisma(new PrismaClient())
 *
 * One line, and it is the line Prisma's own documentation writes for every
 * extension, so it is idiomatic rather than a workaround.
 *
 * ── What identity is, when there is no SQL ────────────────────────────────
 *
 * Every other db operation here is identified by its normalized statement.
 * Prisma hands us `user.findMany` and an arguments object instead, and the
 * arguments are where the meaning is: `findMany` against one model is a dozen
 * different queries depending on what is in `where`, `select` and `include`.
 *
 * So identity is the *shape* of those arguments — their keys, recursively, with
 * every value dropped. `where{email}` and `where{status,createdAt{gte}}` are two
 * operations; the same query run with two different email addresses is one. That
 * is the same bargain normalizeSql strikes for SQL: enough structure to tell
 * queries apart, nothing that could carry data.
 *
 * Dropping values is not a redaction pass that runs afterwards and might miss
 * something — the walk only ever emits keys, so a value has no path to the wire.
 */

import { KIND, startSpan, endSpan, storage, emitSpan } from '../tracer.js'
import { normalizeSql, sqlOperationName } from '../fingerprint.js'
import { estimateBytes } from './result.js'
import { isDriverInstrumented } from '@sixty-sh/core/shared'
import { shapeOf } from './shape.js'
import { captureFrames, relativise } from '../stack.js'

/**
 * @param {object} client a PrismaClient
 * @param {{measureBytes?: boolean}} [options]
 * @returns {object} the instrumented client the application must use
 */
export function instrumentPrisma(client, { measureBytes } = {}) {
  if (typeof client?.$extends !== 'function') return client

  const drivenByPatchedDriver = usesInstrumentedDriver(client)

  return client.$extends({
    name: 'sixty',
    query: {
      async $allOperations({ model, operation, args, query }) {
        // The driver underneath is already reporting this query, in more detail
        // than this layer can. See usesInstrumentedDriver.
        if (drivenByPatchedDriver()) return query(args)

        let span = null
        try {
          span = beginSpan(model, operation, args)
        } catch {
          // Identity is a nicety; running the application is not. A shape we
          // cannot compute must never stop a query.
          span = null
        }
        if (!span) return query(args)

        let result
        try {
          result = await storage.run(span, () => query(args))
        } catch (err) {
          // The query itself failed — a constraint, a dropped connection, a
          // database that is down. That is the application's error and it is
          // passed through exactly as it arrived, measured on the way.
          close(span, err)
          throw err
        }


        try {
          record(span, operation, result, measureBytes)
        } catch { /* measurement must not fail a successful query */ }
        close(span, null)
        return result
      },
    },
  })
}

/**
 * Adapters whose queries reach the database through a client this agent already
 * patches, so their SQL is measured one layer down.
 *
 * A whitelist rather than a guess, because the safe default is the other way
 * round. `@prisma/adapter-neon`, `@prisma/adapter-planetscale` and `-d1` also
 * report a `postgres` or `mysql` provider, but they talk HTTP to a service
 * instead of using `pg` or `mysql2` — nothing else sees those queries, so this
 * layer has to stay the witness. Being wrong in that direction loses one label;
 * being wrong in the other loses the queries entirely.
 */
const DRIVER_BACKED_ADAPTERS = new Map([
  ['@prisma/adapter-pg', 'postgres'],
  ['@prisma/adapter-pg-worker', 'postgres'],
])

/**
 * Is this client's SQL already being measured by a driver we patched?
 *
 * ── Why this check exists ─────────────────────────────────────────────────
 *
 * Prisma 7 removed engine-managed connections. A client is now built on a driver
 * adapter, so `user.findMany` runs its SQL through `pg` — which this agent also
 * instruments. Both layers then measure the same operation, and because both
 * spans are `db` kind, the function above them counts two database calls and
 * twice the rows for one query: an N+1 finding against code that issued a single
 * call, which is the product reporting a defect it invented.
 *
 * Whichever layer survives has to be the SQL one. It carries the statement the
 * database actually ran, which is what makes a plan capturable, an index
 * nameable and a table identifiable; this layer knows only `findMany` and the
 * shape of its arguments.
 *
 * ── Why not detect it from the spans themselves ───────────────────────────
 *
 * Because they are not related. The obvious test — did a child db span end
 * inside this operation — reads `span.dbCalls`, and that is always zero here:
 * Prisma runs the adapter across an async boundary that does not carry our
 * context, so the driver's span is not a descendant of this one. They are two
 * unparented spans describing one query, which is exactly why the double count
 * is invisible until somebody reads a fanout number.
 *
 * ── Why two conditions ────────────────────────────────────────────────────
 *
 * The adapter says which driver *will* run the SQL; the shared registry says
 * which drivers are actually being watched. Both have to hold, and the second is
 * read at query time rather than at setup, because an application may call
 * `instrumentPrisma()` before `init()` has patched anything.
 *
 * Prisma 6 and earlier have no adapter at all — their queries run inside a Rust
 * engine that no patch here can see — so this returns false and the extension
 * stays the only source of measurement. The adapter therefore adjusts itself to
 * whichever Prisma it is given, with no version check.
 */
function usesInstrumentedDriver(client) {
  let driver = null
  try {
    const adapter = client?._engineConfig?.adapter
    driver = adapter ? DRIVER_BACKED_ADAPTERS.get(adapter.adapterName) || null : null
  } catch {
    driver = null
  }
  if (!driver) return () => false
  return () => isDriverInstrumented(driver)
}

/**
 * End a span and hand it over, whatever happens.
 *
 * Called on both paths, including the one already carrying the application's own
 * error. Throwing here would replace that error with ours — the caller would see
 * a failure from inside the agent instead of the constraint violation their code
 * actually needs to handle.
 */
function close(span, err) {
  try {
    endSpan(span, err)
    emitSpan(span)
  } catch {
    /* an unmeasured operation, not a failed one */
  }
}

function beginSpan(model, operation, args) {
  // A raw query really is SQL, so it is identified like all the other SQL here
  // rather than by argument shape.
  const raw = rawSql(operation, args)
  const normalized = raw ? normalizeSql(raw) : shapeIdentity(model, operation, args)
  if (!normalized) return null

  const name = raw
    ? sqlOperationName(normalized)
    : model
      ? `${operation}:${lowerFirst(model)}`
      : operation

  const span = startSpan({ kind: KIND.DB, name, attrs: { normalizedSql: normalized } })
  const frames = relativise(captureFrames(normalized))
  if (frames) span.attrs.frames = frames
  return span
}

/**
 * The SQL behind `$queryRaw`, `$executeRaw` and their Unsafe variants.
 *
 * The tagged forms arrive as template fragments plus separate values, so —
 * exactly as with postgres.js — joining the fragments yields a literal-free
 * statement by construction. The Unsafe forms are a string the caller built and
 * go through the normalizer.
 */
function rawSql(operation, args) {
  if (typeof operation !== 'string' || !operation.startsWith('$')) return null
  const first = Array.isArray(args) ? args[0] : args

  if (first && Array.isArray(first.strings)) return first.strings.join('?')
  if (Array.isArray(first) && Array.isArray(first.raw)) return first.join('?')
  if (typeof first === 'string') return first
  if (typeof first?.sql === 'string') return first.sql
  return null
}

/**
 * `findMany user where{createdAt{gte},status} select{email,id}` — the query's
 * structure with none of its data.
 */
function shapeIdentity(model, operation, args) {
  if (typeof operation !== 'string') return ''
  const head = model ? `${operation} ${lowerFirst(model)}` : operation
  const shape = shapeOf(args, 0)
  return shape ? `${head} ${shape}` : head
}

/**
 * Rows, meaning what it means everywhere else in this product: rows returned for
 * a read, rows affected for a write. pg puts both in `rowCount` and so does
 * this, or a `rows` drift would mean one thing on one client and another on the
 * next.
 *
 * Prisma exposes no column metadata through this hook, so `fields` — the signal
 * that catches `select *` creeping into a hot path — has no source here. It is
 * left unset rather than guessed at from the `select` clause, which would report
 * what the caller asked for rather than what came back.
 */
function record(span, operation, result, measureBytes) {
  if (result === null || result === undefined) {
    span.attrs.rows = 0
    return
  }
  if (Array.isArray(result)) {
    span.attrs.rows = result.length
    if (measureBytes && result.length) span.attrs.bytes = estimateBytes(result)
    return
  }
  // createMany/updateMany/deleteMany resolve to { count }.
  if (typeof result.count === 'number' && String(operation).endsWith('Many')) {
    span.attrs.rows = result.count
    return
  }
  span.attrs.rows = 1
}

const lowerFirst = (s) => (typeof s === 'string' && s ? s[0].toLowerCase() + s.slice(1) : s)
