/**
 * Argument shape: what a query *is*, with none of what it is about.
 *
 * SECURITY BOUNDARY, and the document-database counterpart to normalizeSql.
 *
 * For SQL, identity is the statement with its literals stripped — a string with
 * things taken out of it. That approach has no analogue here. A Prisma argument
 * or a Mongo filter is a tree in which the values sit *beside* the keys,
 * arbitrarily deep, so there is no text to lex and nothing to remove: the values
 * are structurally interleaved with the only part we are allowed to keep.
 *
 * So this walk never removes anything. It emits keys, and a value has no path to
 * the output at all — not a redaction that could miss a case, but a construction
 * in which the unsafe half is never reachable. If you are tempted to add "just
 * the value, when it is a small integer, for readability": don't. That is the
 * change that turns a structural guarantee back into a filter with exceptions.
 *
 * The other job is bounding cardinality, exactly as normalizeSql does. Identity
 * that moved with the data would make every query a new operation, and an
 * operation with no history has nothing to drift against — the detector would
 * have nothing to compare and the product would report nothing at all.
 */

/**
 * Bounds on the walk, so a pathological argument cannot produce an unbounded
 * identity. Both sit far above anything a real query reaches, and the depth cap
 * is also what makes a cyclic object terminate.
 */
export const MAX_DEPTH = 6
export const MAX_KEYS = 24

/** How many stages of an ordered structure — an aggregation pipeline — are kept. */
export const MAX_STAGES = 12

/**
 * Anything that is not a plain object or an array is a *value*, however many
 * properties it happens to have.
 *
 * This is not a nicety. `ObjectId` carries its bytes as own properties `i0`…`i3`,
 * so walking one would put four meaningless keys into the identity of every
 * query that filters by `_id` — which is most of them. `Date`, `Buffer`,
 * `RegExp`, `Decimal128` and every class instance are values in exactly the same
 * sense: their internals are not the query's structure.
 */
function isWalkable(value) {
  if (value === null || typeof value !== 'object') return false
  if (Array.isArray(value)) return true
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/**
 * The shape of one argument tree: `where{createdAt{gte},status}`.
 *
 * Keys are sorted, because two call sites writing the same query with the keys
 * in a different order are the same query, and insertion order would make them
 * two operations that never accumulate a shared history.
 *
 * @param {unknown} value
 * @param {number} [depth]
 * @returns {string} '' when there is no structure to describe
 */
export function shapeOf(value, depth = 0) {
  if (depth > MAX_DEPTH || !isWalkable(value)) return ''

  /*
   * An array contributes the shape of its first element, never its length.
   *
   * `{ id: { $in: [...] } }` with three ids and with three thousand is one
   * operation — the same bargain normalizeSql strikes when it folds
   * `in (?, ?, ?)` down to `in (?)`. Identity that moved with batch size would
   * mint a new operation every time the batch changed.
   *
   * An ordered structure whose elements differ from each other — an aggregation
   * pipeline — is not this case and must not use it. See shapeOfSequence.
   */
  if (Array.isArray(value)) return value.length ? shapeOf(value[0], depth + 1) : ''

  const keys = Object.keys(value).sort().slice(0, MAX_KEYS)
  if (!keys.length) return ''

  const parts = []
  for (const key of keys) {
    const inner = shapeOf(value[key], depth + 1)
    parts.push(inner ? `${key}{${inner}}` : key)
  }
  return parts.join(',')
}

/**
 * The shape of an *ordered* structure, where every element matters.
 *
 * An aggregation pipeline is a list whose entries are deliberately different
 * from one another — `[{$match}, {$group}, {$sort}]` — so it is structure, not
 * data, and taking only the first element the way shapeOf does would collapse
 * every pipeline in the application to the shape of whatever it happened to
 * start with. `$match → $group` and `$match → $lookup → $unwind` would be one
 * operation, which is the difference between a working query and the N+1 that
 * replaced it.
 *
 * @param {unknown[]} values
 * @returns {string}
 */
export function shapeOfSequence(values) {
  if (!Array.isArray(values) || !values.length) return ''
  const stages = values.slice(0, MAX_STAGES).map((stage) => {
    const inner = shapeOf(stage, 1)
    return inner ? `[${inner}]` : '[]'
  })
  if (values.length > MAX_STAGES) stages.push('[…]')
  return stages.join('')
}
