/**
 * Getting build-time findings to the collector.
 *
 * ── Why a file on disk and not an HTTP call from the build ────────────────
 *
 * The obvious design is for the build to POST its findings. It is the wrong one
 * for three reasons, and the third is the one that matters:
 *
 *   1. A build would need an API key. Build environments are where secrets are
 *      most often absent (a local `next build`, a fork's CI) and a plugin that
 *      needs one fails loudly for people who were not trying to use this yet.
 *   2. A build would need network access, and hermetic build environments
 *      deliberately have none.
 *   3. **A finding about code that was never deployed is noise.** Builds happen
 *      on laptops, on branches, on failed pipelines. Reporting from the build
 *      means reporting findings for code that will never run, mixed in with ones
 *      about code serving traffic, and no way to tell them apart.
 *
 * Writing to disk and letting the *runtime* ship it inverts all three. The
 * manifest travels inside the deployment artefact, so it arrives exactly when the
 * code it describes starts running, carrying that release's identity — which is
 * also what makes "this finding was fixed" computable later.
 */

import { writeFileSync, mkdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { env } from '@sixty-sh/node/env'

export const MANIFEST_DIR = '.sixty'
export const MANIFEST_FILE = 'static-findings.json'

// Where builds wrote it before the rename. Read as well as the current location,
// because the build that produced a deployed artefact and the runtime reading it
// are not always the same version of this package — a container built last month
// and restarted today would otherwise silently lose its build-time findings.
const LEGACY_MANIFEST_DIR = '.drift'

// A build with more findings than this has a systemic problem that a list will
// not help with, and the manifest has to stay small enough to ride along in a
// flush.
const MAX_FINDINGS = 500

/**
 * Findings are collected per process rather than per file because the manifest is
 * a property of the build, and a bundler may transform files across many workers
 * in any order. Deduplicated on the way in: a shared component imported by twenty
 * routes is transformed once per importer in some bundlers.
 */
const collected = new Map()
let scheduled = false
let outputRoot = process.cwd()

export function recordFinding(finding) {
  if (collected.size >= MAX_FINDINGS) return
  const key = `${finding.kind}|${finding.file}|${finding.line}|${finding.rule}`
  if (collected.has(key)) return
  collected.set(key, finding)
  scheduleWrite()
}

export function setManifestRoot(root) {
  if (typeof root === 'string' && root) outputRoot = root
}

/**
 * Written on exit rather than after each file, because "the build is finished" is
 * not something a bundler plugin is reliably told. `exit` fires for a successful
 * build and for a crash, and a synchronous write is the only kind allowed there.
 */
function scheduleWrite() {
  if (scheduled) return
  scheduled = true
  process.once('exit', () => {
    try {
      writeManifest()
    } catch {
      // A build must never fail because we could not write a report about it.
    }
  })
}

export function writeManifest(root = outputRoot) {
  if (!collected.size) return null
  const dir = path.join(root, MANIFEST_DIR)
  mkdirSync(dir, { recursive: true })
  const target = path.join(dir, MANIFEST_FILE)
  const body = {
    version: 1,
    generatedAt: new Date().toISOString(),
    ruleCount: new Set([...collected.values()].map((f) => f.rule)).size,
    findings: [...collected.values()],
  }
  writeFileSync(target, JSON.stringify(body), 'utf8')
  return target
}

/**
 * Read the manifest the build left behind. Called once by the runtime.
 *
 * Absence is the normal case, not an error: an app run from source has no build
 * step, and an app whose build produced no findings has nothing to say.
 */
export function readManifest(root = process.cwd()) {
  for (const candidate of [
    env('STATIC_MANIFEST'),
    path.join(root, MANIFEST_DIR, MANIFEST_FILE),
    // Next copies only traced files into `.next/standalone`, and a bare data file
    // is not traced — so the manifest may sit one level up from the server's cwd.
    path.join(root, '..', MANIFEST_DIR, MANIFEST_FILE),
    path.join(root, LEGACY_MANIFEST_DIR, MANIFEST_FILE),
    path.join(root, '..', LEGACY_MANIFEST_DIR, MANIFEST_FILE),
  ]) {
    if (!candidate) continue
    try {
      const parsed = JSON.parse(readFileSync(candidate, 'utf8'))
      if (Array.isArray(parsed?.findings)) return parsed
    } catch {
      /* try the next location */
    }
  }
  return null
}

/** Exported for tests. */
export function resetManifest() {
  collected.clear()
  scheduled = false
}
