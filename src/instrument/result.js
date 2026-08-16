/**
 * Result-size estimation, shared by every database adapter.
 *
 * One copy because the number has to mean the same thing across drivers: a
 * `payload` drift compares a query against its own history, and a service that
 * migrated from one client library to another must not appear to have changed
 * its response sizes because two estimators disagreed about how to count.
 */

/**
 * Cheap serialized-size estimate for a result set.
 *
 * A full JSON.stringify of a large result on every query would itself be a
 * performance problem, so we measure a few rows and extrapolate. Precision does
 * not matter: this exists to catch a payload going from 4KB to 2MB, not to bill
 * anyone on it.
 *
 * @param {unknown[]} rows
 * @returns {number} estimated bytes, 0 if the rows cannot be measured safely
 */
export function estimateBytes(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return 0
  const sampleSize = Math.min(rows.length, 5)
  let sampled = 0
  for (let i = 0; i < sampleSize; i++) {
    try {
      sampled += JSON.stringify(rows[i])?.length || 0
    } catch {
      return 0 // circular or non-serializable; not worth the risk
    }
  }
  return Math.round((sampled / sampleSize) * rows.length)
}
