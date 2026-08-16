/**
 * Turn on function-level tracing for a service with no build step.
 *
 *   node --import @sixty-sh/node/register src/server.js
 *   tsx  --import @sixty-sh/node/register src/server.ts
 *
 * Options come from the environment, because the only place to configure a
 * process started by a Dockerfile CMD is its environment:
 *
 *   SIXTY_INSTRUMENT=0             turn the transform off without unwiring it
 *   SIXTY_INSTRUMENT_SYNC=1        also wrap exported synchronous functions
 *   SIXTY_INSTRUMENT_INCLUDE=a,b   only files matching these substrings/globs
 *   SIXTY_INSTRUMENT_EXCLUDE=a,b   never these (node_modules is always excluded)
 *   SIXTY_RUNTIME_MODULE=@x/y      specifier the injected import should use
 *   SIXTY_ROOT=/app                path prefix stripped from operation names
 *
 * ── Why the runtime module is resolved here, before anything is wrapped ───
 *
 * The transform injects `import { wrap } from '<runtimeModule>'` into the
 * application's own files. If that specifier does not resolve, every file it
 * touched fails to load and the service does not start — the agent would have
 * taken the app down, which is the one outcome a monitoring tool may never
 * cause.
 *
 * It is not hypothetical. This package is installed under at least three names:
 * its own, the GitHub Packages name (@andana-to/drift-node), and an npm alias
 * (andana installs it as @drift/node). A default that is right for one is wrong
 * for the others.
 *
 * So the specifier is resolved from the application's own directory first. If
 * it does not resolve, instrumentation stays off and says so, and the service
 * runs exactly as it would have without this flag.
 */

import { register } from 'node:module'
import { createRequire } from 'node:module'
import path from 'node:path'
import { env } from '@sixty-sh/node/env'

const list = (v) => (v ? v.split(',').map((s) => s.trim()).filter(Boolean) : [])

const runtimeModule = env('RUNTIME_MODULE') || '@sixty-sh/node'

// @babel/core is a peer dependency, so a service can perfectly well have this
// package and not have Babel. Checked here, in the main thread, because a failed
// import inside a loader hook takes the process with it — the transform is
// optional, and it has to fail like something optional.
if (
  env('INSTRUMENT') !== '0' &&
  resolves(runtimeModule) &&
  resolves('@babel/core', 'function instrumentation needs @babel/core installed alongside it')
) {
  register('./hooks.js', import.meta.url, {
    data: {
      root: env('ROOT') || process.cwd(),
      runtimeModule,
      includeSync: env('INSTRUMENT_SYNC') === '1',
      include: list(env('INSTRUMENT_INCLUDE')),
      exclude: list(env('INSTRUMENT_EXCLUDE')),
    },
  })
}

/** Can the app import this specifier? Asked from the app's directory, not ours. */
function resolves(specifier, hint) {
  try {
    createRequire(path.join(process.cwd(), 'package.json')).resolve(specifier)
    return true
  } catch {
    console.warn(
      `sixty: cannot resolve "${specifier}" from ${process.cwd()}, so functions are not ` +
        `instrumented (HTTP and database spans are unaffected). ` +
        (hint || `Set SIXTY_RUNTIME_MODULE to the name this package is installed under.`)
    )
    return false
  }
}
