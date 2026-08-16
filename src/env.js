/**
 * Configuration, under both names.
 *
 * ── Why this lives in the Node package and not in core ────────────────────
 *
 * It reads `process.env`, and core is forbidden from touching `process` — it runs
 * in browsers, and a portability test enforces that rather than trusting anyone
 * to remember. Core takes configuration as arguments; deciding *where*
 * configuration comes from is an adapter's job, which is what this package is.
 * The browser proxy has its own two-line version for the same reason: it is
 * handed an env object rather than reading one.
 *
 * ── Why the old name still works ──────────────────────────────────────────
 *
 * The product is called sixty, so its variables are `SIXTY_*`. They used to be
 * `DRIFT_*`, and that name is not ours to retire: it is set in other people's
 * deployments — a Vercel project, a Dockerfile, a Fly secret, a CI job someone
 * configured once and has not thought about since. Renaming without reading the
 * old name would not produce an error anybody could act on. It would produce an
 * agent that starts cleanly, finds no key, and reports nothing, in exactly the
 * silence this product exists to eliminate.
 *
 * So `SIXTY_X` wins, `DRIFT_X` still answers, and everything the system *emits*
 * — docs, install prompts, the UI, bootstrap output — says `SIXTY_X`. The old
 * name is a door held open behind us, not a second name we maintain.
 *
 * Nothing here warns when the old name is used. A warning would fire on every
 * boot of a correctly-configured service that simply predates the rename, which
 * teaches people to filter our log lines out.
 */

/** The environment this runtime can see. A browser has no `process`. */
const source = () =>
  (typeof process !== 'undefined' && process.env) || {}

/**
 * @param {string} name the suffix, without a prefix: 'API_KEY', not 'SIXTY_API_KEY'
 * @param {string} [fallback]
 */
export function env(name, fallback = undefined) {
  const e = source()
  // Emptiness is checked per name rather than after choosing one. `SIXTY_X=` in a
  // compose file is someone who added the variable and has not filled it in yet —
  // if that shadowed a `DRIFT_X` that is actually set, adding the new name would
  // break a working deployment, which is the one outcome this file exists to
  // prevent.
  for (const key of [`SIXTY_${name}`, `DRIFT_${name}`]) {
    const value = e[key]
    if (value !== undefined && value !== '') return value
  }
  return fallback
}

/** Same lookup, as a number, for the many `*_MS` and `*_RATE` knobs. */
export function envNumber(name, fallback) {
  const raw = env(name)
  if (raw === undefined) return fallback
  const n = Number(raw)
  return Number.isFinite(n) ? n : fallback
}

/** Which name was actually set, for anything that needs to say so. */
export function envName(name) {
  const e = source()
  if (e[`SIXTY_${name}`] !== undefined) return `SIXTY_${name}`
  if (e[`DRIFT_${name}`] !== undefined) return `DRIFT_${name}`
  return null
}
