import { planShape, planKey } from '../plan.js'
import { setPlan } from '@sixty-sh/core/shared'

/**
 * Ask Postgres how it intends to run a query, once.
 *
 * ── Why this is the signal worth having ───────────────────────────────────
 *
 * Everything else this agent measures is a symptom. Rows went up, latency went up,
 * a function makes more queries than it did. A plan change is the *cause*: the
 * moment a query stops using an index is the moment it becomes the incident, and
 * every other number only reflects it afterwards — usually days afterwards, once
 * the table is large enough for the difference to show.
 *
 * It is also the finding a person can act on without understanding any of this.
 * "This got slower" invites a shrug; "this stopped using orders_user_id_idx"
 * names the fix.
 *
 * ── The three rules that make this safe to run in production ──────────────
 *
 * 1. EXPLAIN, never EXPLAIN ANALYZE. ANALYZE *executes* the statement to measure
 *    it — doubling the load of every sampled query and, for anything that writes,
 *    performing the write a second time. Planning alone is microseconds and has no
 *    side effects.
 *
 * 2. GENERIC_PLAN, so no parameter is ever bound. Postgres 16 added it precisely
 *    for this: it plans a parameterised statement without values. That is what
 *    keeps the privacy boundary intact — there is no step at which a customer's
 *    data could enter a plan, rather than a promise to strip it afterwards.
 *
 * 3. Read-only statements only. A generic plan of an UPDATE is harmless in theory,
 *    and "in theory" is not the standard for something running inside somebody
 *    else's database connection.
 *
 * ── Why once per query and not on a sample rate ───────────────────────────
 *
 * A plan is a property of the statement, the schema and the statistics — not of
 * the call. Two executions a second apart plan identically. So this runs on first
 * sighting of a query and never again for the life of the process, exactly like
 * stack capture, and its cost amortises to nothing. A new deploy is a new process,
 * which is also precisely when a plan is worth re-checking.
 */

// Only statements that read. Anything else is refused before it reaches the
// database, rather than relying on GENERIC_PLAN being side-effect free.
const READ_ONLY = /^\s*(select|with)\b/i

// A query already carrying its own EXPLAIN, or multiple statements, is not
// something to wrap in another EXPLAIN.
const UNSAFE = /^\s*explain\b|;\s*\S/i

const seen = new Set()
const MAX_TRACKED = 500

/**
 * @param {(sql: string) => Promise<object>} run issues a statement *without*
 *   instrumentation. It must not be the patched `client.query`: the EXPLAIN would
 *   then be traced like any other query, creating a span of its own and counting
 *   toward the fanout of whatever was running — which silently doubles every query
 *   count in the system. The unit tests for pg caught exactly that.
 * @param {string} text the statement as the application wrote it
 * @param {string} key stable identity for the query — the normalized form
 * @returns {Promise<{shape: object, key: string, summary: string, scans: string[], seqScans: string[]}|null>}
 */
export async function capturePlan(run, text, key) {
  if (typeof run !== 'function') return null
  if (typeof text !== 'string' || !READ_ONLY.test(text) || UNSAFE.test(text)) return null
  if (seen.has(key) || seen.size >= MAX_TRACKED) return null
  seen.add(key)

  try {
    // Its own statement on the same connection, after the real query has already
    // returned. Nothing the application is waiting on is behind this.
    const result = await run(`explain (generic_plan, format json) ${text}`)
    const raw = result?.rows?.[0]?.['QUERY PLAN']
    const shaped = planShape(typeof raw === 'string' ? JSON.parse(raw) : raw)
    if (!shaped) return null
    const plan = { ...shaped, key: planKey(shaped.shape) }
    // Registered against the statement rather than returned to a dead span — see
    // the note in core/shared.js. The next execution of this query carries it.
    setPlan(key, plan)
    return plan
  } catch {
    /*
     * Swallowed, deliberately and completely.
     *
     * There are several ordinary reasons this fails — a Postgres older than 16 has
     * no GENERIC_PLAN, a statement may reference a temp table that no longer
     * exists, a parameter may be untypable, the role may lack rights on something
     * the planner touches. None of them is the application's problem, and an
     * observability agent that turns a planning quirk into a runtime error in
     * somebody's request path has done far more harm than the signal is worth.
     *
     * `seen` was already marked, so a query that cannot be explained is attempted
     * once and then left alone rather than retried on every execution.
     */
    return null
  }
}

/** Exported for tests: forget what has been explained. */
export function resetPlanCache() {
  seen.clear()
}
