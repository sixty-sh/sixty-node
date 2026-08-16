/**
 * What MySQL did to answer, read from performance_schema.
 *
 * ── The gap this closes ───────────────────────────────────────────────────
 *
 * The Postgres adapters ask the database how it intends to run a statement, and
 * that plan is the only finding in this product that names a *cause* rather than
 * a symptom: "this stopped using orders_user_id_idx" tells somebody what to do.
 * MySQL cannot be asked the same question — `EXPLAIN` there wants real parameter
 * values, and this agent drops values at the moment it sees them, so obtaining a
 * plan would mean retaining somebody's data in order to send it back to their own
 * database in a statement we composed. That was refused, and it stays refused.
 *
 * But the plan is not the only route to the answer. MySQL keeps per-statement
 * counters in `performance_schema.events_statements_summary_by_digest`, and
 * crucially the server has already normalized them: `DIGEST_TEXT` is the
 * statement with its literals replaced by `?`, produced by MySQL's own digester
 * before we ever see it. So this reads a table of shapes and counters. There is
 * no step at which a value could be present, which is the same guarantee
 * GENERIC_PLAN provides on the other side, reached a different way.
 *
 * What it yields is the single most actionable fact about a query:
 *
 *   rows examined / rows sent — 100,000 rows read to return 10 is a missing index
 *   SUM_NO_INDEX_USED         — the full-scan flag, which is Seq Scan by another name
 *
 * ── Why it is reported as a plan ──────────────────────────────────────────
 *
 * Because it is one. Everything downstream — `op_plans`, the plan drift
 * comparison, the standing-pattern rule that fires on a table read without an
 * index, the finding kind, the label, the MCP explanation — already exists and
 * already says the right sentence. Adding a parallel MySQL-shaped path would
 * duplicate all of it to reach the same screen.
 *
 * ── Why a ratio and never a total ─────────────────────────────────────────
 *
 * The digest counters are server-wide. Five application instances against one
 * database each see the sum of all five, so a *total* reported by each of them
 * would be counted five times over at the collector, and the number would grow
 * with the size of the fleet rather than with anything real. A ratio — rows
 * examined per row returned — is a property of how the server executes the
 * statement, and it is the same number however many instances are asking.
 */

import { setPlan } from '@sixty-sh/core/shared'
import { sqlOperationName } from '../fingerprint.js'

/** Statements this process has actually run: canonical form → our identity. */
const known = new Map()
const MAX_KNOWN = 500

/** Counters as of the first poll, so everything reported is a delta from it. */
let baseline = null
let failures = 0
let timer = null

/**
 * How many executions must accumulate before a ratio is worth believing.
 *
 * A statement seen twice can have examined ten thousand rows because it was the
 * first call after a restart with a cold buffer pool. The finding this produces
 * says "you are missing an index", which is a claim worth being sure of.
 */
const MIN_EXECUTIONS = 20

/** Consecutive failures after which polling stops for the life of the process. */
const MAX_FAILURES = 3

const DIGEST_QUERY = `
  select digest_text, count_star, sum_rows_sent, sum_rows_examined,
         sum_no_index_used, sum_created_tmp_disk_tables
    from performance_schema.events_statements_summary_by_digest
   where digest_text is not null
   order by sum_timer_wait desc
   limit 500`

/**
 * Reduce a statement to a form both sides can agree on.
 *
 * MySQL's digester and our normalizer independently produce "the statement
 * without its literals", and they disagree about everything cosmetic: MySQL
 * upper-cases keywords and keeps backticks, we lower-case and collapse the space
 * around punctuation. Neither is more correct, so both go through this before
 * being compared.
 *
 * MySQL also truncates a long digest with `...`, which is why a trailing ellipsis
 * is dropped rather than treated as part of the statement.
 */
export function canonicalize(sql) {
  if (typeof sql !== 'string') return ''
  return sql
    .toLowerCase()
    .replace(/[`"]/g, '')
    .replace(/\s*\.\.\.\s*$/, '')
    // `in (?, ?, ?)` and MySQL's own `in (...)` are the same shape.
    .replace(/\bin\s*\(\s*(\.\.\.|\?(\s*,\s*\?)*)\s*\)/g, 'in(?)')
    .replace(/\s+/g, ' ')
    .replace(/\s*([(),;])\s*/g, '$1')
    .replace(/\s*;\s*$/, '')
    .trim()
}

/**
 * Record that this process runs this statement.
 *
 * Only statements we have run are ever looked up in the digest table, which is
 * both a noise filter and a scoping one: a shared MySQL server carries digests
 * for every application connected to it, and none of the others are ours to
 * measure or to report.
 */
export function rememberStatement(normalized) {
  if (!normalized || known.size >= MAX_KNOWN) return
  const key = canonicalize(normalized)
  if (!key || known.has(key)) return
  known.set(key, normalized)
}

/**
 * Turn one digest row into the plan-shaped record the rest of the system reads.
 *
 * Exported for tests: this is where the arithmetic lives, and the arithmetic is
 * the part that decides whether somebody is told they are missing an index.
 */
export function planFromDigest(delta, normalized) {
  const calls = delta.calls
  if (!calls || calls < MIN_EXECUTIONS) return null

  const sent = Math.max(delta.rowsSent, 0)
  const examined = Math.max(delta.rowsExamined, 0)
  const noIndexUsed = delta.noIndex > 0
  const tmpDiskTables = delta.tmpDiskTables

  /*
   * Rows examined per row *returned*, with a floor of one returned row.
   *
   * A statement that returns nothing has examined everything for no result,
   * which is the worst version of this rather than an undefined one — dividing
   * by the real zero would report Infinity and dividing by calls would quietly
   * rescale it into something that looks fine.
   */
  const examinedPerRow = examined / Math.max(sent, 1)
  const examinedPerCall = examined / calls

  // The table, taken from the identity we already computed. A join reads more
  // than one and only the first is named here — enough to point at the query,
  // and the statement itself is carried alongside for the rest.
  const table = String(sqlOperationName(normalized) || '').split(':')[1] || null

  return {
    shape: {
      engine: 'mysql',
      source: 'performance_schema',
      noIndexUsed,
      examinedPerRow: round(examinedPerRow),
      examinedPerCall: round(examinedPerCall),
      rowsSentPerCall: round(sent / calls),
      tmpDiskTables: tmpDiskTables > 0 ? tmpDiskTables : undefined,
      samples: calls,
    },
    /*
     * The identity used to answer "did this change between releases".
     *
     * Whether an index was used at all, plus the order of magnitude of the
     * examined ratio. Bucketed by magnitude because the raw ratio moves a little
     * every hour as the data does, and a key that moved with it would report a
     * plan change on every deploy that changed nothing.
     */
    key: `mysql:noindex=${noIndexUsed ? 1 : 0}:examined=${magnitude(examinedPerRow)}`,
    summary: summarize(noIndexUsed, examinedPerRow, table, tmpDiskTables),
    scans: table ? [table] : [],
    // Only a statement that used no index at all is a scan. Everything
    // downstream keys the standing-pattern finding on this being non-empty, and
    // a query with a good index that happens to read a lot is not that finding.
    seqScans: noIndexUsed && table ? [table] : [],
  }
}

function summarize(noIndexUsed, examinedPerRow, table, tmpDiskTables) {
  const where = table ? ` on ${table}` : ''
  const parts = []
  if (noIndexUsed) parts.push(`no index used${where}`)
  if (examinedPerRow >= 10) {
    parts.push(`examines ~${Math.round(examinedPerRow)} rows for every row returned`)
  }
  if (tmpDiskTables > 0) parts.push('spills a temporary table to disk')
  return parts.join(', ') || `reads${where} with an index`
}

/**
 * Start polling. Returns a function that stops it.
 *
 * @param {() => ((sql: string) => Promise<object[]>)|null} getRunner supplies an
 *   *uninstrumented* query function, or null when no connection has been seen
 *   yet. Uninstrumented matters: routing this through the patched method would
 *   give the agent's own bookkeeping a span, credit it to whatever the
 *   application was doing, and inflate that operation's fanout.
 */
export function startDigestPolling(getRunner, { intervalMs, onWarn } = {}) {
  const every = Number.isFinite(intervalMs) && intervalMs > 0 ? intervalMs : 60_000
  if (timer) return stopDigestPolling

  const tick = async () => {
    if (!known.size) return
    const run = getRunner?.()
    if (typeof run !== 'function') return

    try {
      const rows = await run(DIGEST_QUERY)
      apply(Array.isArray(rows) ? rows : [])
      failures = 0
    } catch (err) {
      /*
       * Only a permanent condition retires this.
       *
       * `performance_schema` disabled, or the credential lacking SELECT on it, is
       * a property of the installation: it will be just as true in an hour, so
       * giving up is right and saying so once is right. A dropped connection or a
       * server restart is not — the next tick will very likely succeed, and
       * counting those toward the same budget means three unlucky minutes cost a
       * customer their index diagnostics until the process restarts. A database
       * that goes down and comes back is the ordinary case, not the exception.
       */
      if (!isPermanent(err)) return

      failures += 1
      if (failures >= MAX_FAILURES) {
        stopDigestPolling()
        // Said once, and then never again: an agent that logs this every minute
        // for the life of the process has become the problem it was installed to
        // find.
        onWarn?.(
          'sixty: cannot read performance_schema.events_statements_summary_by_digest ' +
            `(${err.message}). MySQL index diagnostics are off; everything else is unaffected.`
        )
      }
    }
  }

  timer = setInterval(tick, every)
  timer.unref?.()
  return stopDigestPolling
}

export function stopDigestPolling() {
  if (timer) clearInterval(timer)
  timer = null
}

/**
 * Fold a poll's rows into whatever is already known.
 *
 * The first poll only establishes a baseline. Counters in this table are
 * cumulative since the server started, so reporting them as they stand would
 * describe a week of traffic — including whatever ran before this process
 * existed — as though it were this release's behaviour.
 */
export function apply(rows) {
  const now = new Map()
  for (const row of rows) {
    const canonical = canonicalize(row.digest_text ?? row.DIGEST_TEXT)
    if (!canonical || !known.has(canonical)) continue
    now.set(canonical, {
      calls: num(row.count_star ?? row.COUNT_STAR),
      rowsSent: num(row.sum_rows_sent ?? row.SUM_ROWS_SENT),
      rowsExamined: num(row.sum_rows_examined ?? row.SUM_ROWS_EXAMINED),
      noIndex: num(row.sum_no_index_used ?? row.SUM_NO_INDEX_USED),
      tmpDiskTables: num(row.sum_created_tmp_disk_tables ?? row.SUM_CREATED_TMP_DISK_TABLES),
    })
  }

  if (!baseline) {
    baseline = now
    return 0
  }

  let registered = 0
  for (const [canonical, current] of now) {
    const normalized = known.get(canonical)
    const before = baseline.get(canonical)
    const delta = before ? subtract(current, before) : current
    // A counter that went backwards means the server restarted or the digest was
    // evicted from the table. Rebase rather than report a negative.
    if (delta.calls < 0) {
      baseline.set(canonical, current)
      continue
    }
    const plan = planFromDigest(delta, normalized)
    if (!plan) continue
    // `setPlan` keeps the first record for a statement and ignores the rest, so
    // this is a first-sighting count rather than a write count.
    setPlan(normalized, plan)
    registered += 1
  }
  return registered
}

const subtract = (a, b) => ({
  calls: a.calls - b.calls,
  rowsSent: a.rowsSent - b.rowsSent,
  rowsExamined: a.rowsExamined - b.rowsExamined,
  noIndex: a.noIndex - b.noIndex,
  tmpDiskTables: a.tmpDiskTables - b.tmpDiskTables,
})

const num = (v) => {
  const n = typeof v === 'bigint' ? Number(v) : Number(v)
  return Number.isFinite(n) ? n : 0
}

const round = (n) => Math.round(n * 100) / 100
const magnitude = (n) => Math.max(0, Math.round(Math.log10(Math.max(n, 1))))

/**
 * Is this failure a fact about the installation rather than about this moment?
 *
 * The permanent ones are the table not being there and the credential not being
 * allowed to read it. Everything else — a closed connection, a restart, a
 * timeout, a pool with nothing to give — is weather.
 */
const PERMANENT_CODES = new Set([
  'ER_NO_SUCH_TABLE',            // performance_schema not compiled in
  'ER_TABLEACCESS_DENIED_ERROR', // no SELECT on the table
  'ER_DBACCESS_DENIED_ERROR',    // no access to the schema
  'ER_SPECIFIC_ACCESS_DENIED_ERROR',
  'ER_UNKNOWN_TABLE',
])

export function isPermanent(err) {
  if (!err) return false
  if (PERMANENT_CODES.has(err.code)) return true
  // Not every driver version sets a code; the text is the fallback, and it is
  // deliberately narrow so that "connection lost" never reads as permanent.
  return /doesn't exist|does not exist|denied|unknown table/i.test(err.message || '')
}

/** Forget everything. Exported for tests. */
export function resetDigestStats() {
  known.clear()
  baseline = null
  failures = 0
  stopDigestPolling()
}
