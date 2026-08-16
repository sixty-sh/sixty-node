/**
 * A query plan, reduced to its shape.
 *
 * ── Why the shape and not the plan ────────────────────────────────────────
 *
 * A plan as Postgres emits it is mostly numbers: startup cost, total cost, row
 * estimate, width, loops. Every one of those moves whenever the statistics move,
 * which is after every autovacuum — so a detector comparing plans literally would
 * fire constantly and mean nothing.
 *
 * What actually matters is structural, and it changes rarely: this query used to
 * use an index and now scans the table; this join used to hash and now nested-loops
 * over a million rows. Those are the changes that take a service down, and they are
 * invisible in a latency chart until they already have.
 *
 * So costs are dropped entirely and only the operations survive: node types, the
 * relations they touch, the indexes they use, join strategies. Two plans with the
 * same shape are doing the same work in the same way, whatever the estimates say.
 *
 * ── Why this is safe to send ──────────────────────────────────────────────
 *
 * The shape contains table names, column names in sort and join keys, and index
 * names. It contains no values, because it is produced from `EXPLAIN
 * (GENERIC_PLAN)` — which plans a parameterised statement without ever binding a
 * parameter. There is no step at which a value could enter it. Schema identifiers
 * are already transmitted in `normalized_sql`, so this discloses nothing new.
 */

/**
 * Node fields that describe *what is being done*, in the order they read best.
 * Everything absent from this list — Total Cost, Plan Rows, Plan Width, Startup
 * Cost, Parallel Aware, Async Capable — is estimate or execution detail, and is
 * deliberately discarded.
 */
const STRUCTURAL = [
  'Node Type',
  'Join Type',
  'Strategy',
  'Relation Name',
  'Index Name',
  'Scan Direction',
  'Parent Relationship',
]

/** Depth guard: a pathological plan should not become a pathological payload. */
const MAX_DEPTH = 12
const MAX_NODES = 120

/**
 * Reduce an EXPLAIN (FORMAT JSON) result to a stable, comparable shape.
 *
 * @param {object|Array} explain the parsed `QUERY PLAN` value
 * @returns {{shape: object, summary: string, scans: string[], seqScans: string[]} | null}
 */
export function planShape(explain) {
  const root = Array.isArray(explain) ? explain[0]?.Plan : explain?.Plan
  if (!root) return null

  let nodes = 0
  const scans = []

  const walk = (node, depth) => {
    if (!node || depth > MAX_DEPTH || nodes >= MAX_NODES) return null
    nodes++

    const out = {}
    for (const field of STRUCTURAL) {
      if (node[field] !== undefined && node[field] !== null) out[field] = node[field]
    }

    // Recorded separately because "which tables are being scanned, and how" is the
    // question a reader has, and digging it back out of a nested tree to answer it
    // would mean every consumer re-implementing this walk.
    if (typeof node['Node Type'] === 'string' && /Scan/.test(node['Node Type'])) {
      const rel = node['Relation Name']
      const idx = node['Index Name']
      if (rel) scans.push(idx ? `${node['Node Type']} ${rel} using ${idx}` : `${node['Node Type']} ${rel}`)
    }

    // The presence of a filter is structural; its contents are not. `Filter` text
    // in a generic plan holds parameter placeholders rather than values, but
    // recording only whether one exists keeps that true by construction rather
    // than by inspection.
    if (node.Filter) out.Filtered = true
    if (node['Index Cond']) out.IndexCond = true
    if (node['Hash Cond']) out.HashCond = true

    const kids = Array.isArray(node.Plans) ? node.Plans : []
    if (kids.length) {
      const children = kids.map((k) => walk(k, depth + 1)).filter(Boolean)
      if (children.length) out.Plans = children
    }
    return out
  }

  const shape = walk(root, 0)
  if (!shape) return null

  // Two lists, because they answer different questions and conflating them was a
  // bug with teeth. `scans` is every scan node, which is what a human reading a
  // summary wants. `seqScans` is only the sequential ones — the reads with no
  // index — which is what the detector reports as a defect. They were the same
  // array, stored in a column called `seq_scans`, so a primary-key lookup
  // returning one row was reported as reading a table without an index.
  return { shape, summary: summarize(shape), scans, seqScans: sequentialScans(shape) }
}

/**
 * A one-line description, for a feed card that has no room for a tree.
 *
 * Reads outside-in — the top node is what the query *is*, and the scans are what it
 * costs — because "Aggregate over a Seq Scan on orders" is the sentence a person
 * would say out loud.
 */
function summarize(shape) {
  const top = shape['Node Type'] || 'Plan'
  const scans = []
  const collect = (n) => {
    if (typeof n['Node Type'] === 'string' && /Scan/.test(n['Node Type']) && n['Relation Name']) {
      scans.push(
        n['Index Name']
          ? `${n['Node Type'].replace(' Scan', '')} on ${n['Relation Name']}`
          : `${n['Node Type'].replace(' Scan', '')} on ${n['Relation Name']}`
      )
    }
    for (const k of n.Plans || []) collect(k)
  }
  collect(shape)
  if (!scans.length) return top
  return `${top} over ${[...new Set(scans)].join(', ')}`
}

/**
 * A stable identity for a shape, so "did the plan change" is one comparison.
 *
 * Key order is normalised on the way in — Postgres emits fields in a consistent
 * order today, but a shape whose identity depended on that would report a change
 * the first time a minor release reordered them.
 */
export function planKey(shape) {
  return JSON.stringify(canonical(shape))
}

function canonical(node) {
  if (Array.isArray(node)) return node.map(canonical)
  if (!node || typeof node !== 'object') return node
  const out = {}
  for (const k of Object.keys(node).sort()) out[k] = canonical(node[k])
  return out
}

/**
 * Is this plan worth complaining about on its own, with no previous release?
 *
 * A sequential scan is not inherently wrong — on a small table it is the fastest
 * thing available, and Postgres chooses it correctly all day. It becomes a finding
 * when the query is also returning or examining a lot of rows, which is the caller's
 * knowledge rather than the plan's. So this reports the fact and lets the detector,
 * which can see the row counts, decide.
 */
export function sequentialScans(shape) {
  const found = []
  const walk = (n) => {
    if (n['Node Type'] === 'Seq Scan' && n['Relation Name']) found.push(n['Relation Name'])
    for (const k of n.Plans || []) walk(k)
  }
  if (shape) walk(shape)
  return found
}
