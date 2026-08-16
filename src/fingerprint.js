/**
 * Operation identity.
 *
 * Everything else in this module is the portable SQL/route normalization from
 * `@sixty-sh/core/sql`, re-exported so `@sixty-sh/node/fingerprint` keeps its whole
 * surface. The hash itself lives here rather than in core for two reasons:
 * only the collector ever computes one — the agent ships normalized shapes and
 * lets the server assign identity — and hand-rolling SHA-256 into a package
 * that loads into other people's production processes would be real risk for
 * no benefit.
 *
 * The NUL separators below are load-bearing. They are what stops
 * ('db', 'ab', 'c') and ('db', 'a', 'bc') from colliding, and every
 * operations.fingerprint already stored in Postgres was computed with them.
 */

import { createHash } from 'node:crypto'

export * from '@sixty-sh/core/sql'

export function fingerprint(kind, name, extra = '') {
  return createHash('sha256').update(`${kind}\x00${name}\x00${extra}`).digest()
}
