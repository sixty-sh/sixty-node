/**
 * @sixty-sh/node — public entry point.
 *
 *   import { init } from '@sixty-sh/node'
 *   init()   // reads SIXTY_API_KEY, SIXTY_SERVICE, SIXTY_RELEASE from env
 *
 * Everything else is automatic: HTTP routes, pg queries, and any function the
 * build transform wrapped.
 *
 * The `DRIFT_*` spelling of every variable still works — see @sixty-sh/node/env.
 */

import { createRequire } from 'node:module'
import { env as sixtyEnv, envNumber as sixtyEnvNumber } from '@sixty-sh/node/env'
import { Aggregator, spanKey } from '@sixty-sh/core/aggregator'
import { Exporter } from '@sixty-sh/core/exporter'
import { setWrapEnabled, wrap, traceFunction, annotate } from '@sixty-sh/core/wrap'
// These two are the Node adapter, and importing them is what installs it:
// AsyncLocalStorage as the span context, and the working directory as the root
// for captured frames. Import order puts both in place before the first span.
import { KIND, setSpanSink, selfTime } from './tracer.js'
import './stack.js'
import { instrumentPg } from './instrument/pg.js'
import { instrumentMysql2 } from './instrument/mysql2.js'
import { instrumentPostgresJs } from './instrument/postgres-js.js'
import { instrumentMongodb } from './instrument/mongodb.js'
import { instrumentHttp, setRoute, setSampleRate } from './instrument/http.js'
import { instrumentOutbound } from './instrument/outbound.js'
import { readManifest } from './transform/manifest.js'

export { wrap, traceFunction, annotate, setRoute }
/*
 * Prisma is the one client the agent cannot install behind the application's
 * back: `$extends` returns a new client rather than modifying the one it was
 * given. So it is exported for the app to apply, and `init()` cannot do it.
 *
 *   export const prisma = instrumentPrisma(new PrismaClient())
 */
export { instrumentPrisma } from './instrument/prisma.js'
export { DDSketch } from './sketch.js'
export { normalizeSql, sqlOperationName, templatePath, fingerprint } from './fingerprint.js'

let started = false
let state = null

export function init(options = {}) {
  if (started) return state
  const config = resolveConfig(options)

  if (!config.apiKey) {
    config.onWarn(
      'sixty: no API key found (set SIXTY_API_KEY or pass { apiKey }). Agent is inactive.'
    )
    return null
  }

  const aggregator = new Aggregator({ onWarn: config.onWarn })
  const exporter = new Exporter(config)

  setSpanSink((span) => {
    try {
      aggregator.record(span)
      maybeKeepExemplar(span, exporter, config)
    } catch (err) {
      // An agent bug must never surface as an application error.
      config.onWarn(`sixty: internal error recording span: ${err.message}`)
    }
  })

  setSampleRate(config.sampleRate)
  setWrapEnabled(true)

  // pg is instrumented by patching the module the app already loaded. We
  // resolve it from the app's own resolution paths so a hoisted/duplicated
  // install still gets the right copy.
  const pgLoaded = tryInstrumentPg(config)
  const mysqlLoaded = tryInstrumentMysql2(config)
  const postgresJsLoaded = tryInstrumentPostgresJs(config)
  const mongoLoaded = tryInstrumentMongodb(config)
  const httpLoaded = instrumentHttp({
    shouldIgnore: (url) => config.ignoreUrls.some((re) => re.test(url)),
  })

  /*
   * Outbound calls, so time spent waiting on somebody else's API stops being
   * counted as our own code being slow.
   *
   * The collector is excluded, and not as an optimisation: the exporter flushes
   * with fetch, so instrumenting it would make the agent measure itself, report
   * that measurement, and measure the report. The endpoint is the one URL this
   * process must never observe.
   */
  const outboundLoaded = instrumentOutbound({
    shouldIgnore: (url) => url.startsWith(config.endpoint) || config.ignoreUrls.some((re) => re.test(url)),
  })

  // Build-time findings, shipped once.
  //
  // Sent by the runtime rather than by the build because a finding only matters
  // once the code carrying it is actually running: builds happen on laptops, on
  // branches, and on pipelines that failed. Arriving this way, the manifest
  // carries the release identity of the deployment it is part of, which is what
  // makes "someone fixed this" computable later. See transform/manifest.js.
  let pendingStatic = null
  try {
    const manifest = readManifest()
    if (manifest?.findings?.length) {
      pendingStatic = { ruleCount: manifest.ruleCount || 0, findings: manifest.findings }
    }
  } catch {
    /* no manifest is the normal case for an app run from source */
  }

  const drainStatic = () => {
    const section = pendingStatic
    pendingStatic = null
    return section
  }

  const send = () =>
    exporter
      .flush(aggregator.drain(), { sections: { static: drainStatic() } })
      .catch(() => {})

  const timer = setInterval(send, config.flushIntervalMs)
  timer.unref?.()

  const flushNow = send
  process.once('beforeExit', flushNow)
  process.once('SIGTERM', flushNow)

  started = true
  state = {
    config,
    aggregator,
    exporter,
    flush: flushNow,
    pgLoaded,
    mysqlLoaded,
    postgresJsLoaded,
    mongoLoaded,
    httpLoaded,
    outboundLoaded,
  }

  if (config.debug) {
    const db =
      [
        pgLoaded && 'pg',
        mysqlLoaded && 'mysql2',
        postgresJsLoaded && 'postgres.js',
        mongoLoaded && 'mongodb',
      ]
        .filter(Boolean)
        .join('+') || 'none'
    config.onWarn(
      `sixty: active — service=${config.service} env=${config.environment} ` +
        `release=${config.release || '(none)'} db=${db} http=${httpLoaded}`
    )
  }
  return state
}

/**
 * Instrument node-postgres.
 *
 * Prefers a module handle the application passes in:
 *
 *   import pg from 'pg'
 *   init({ pg })
 *
 * That is not ceremony. Under pnpm, every package gets its own symlinked
 * `node_modules`, so resolving `pg` from `process.cwd()` can hand back a
 * *different copy* than the one the app imported — a real module instance with
 * a real `Client.prototype`, patched to no effect. The failure is silent: the
 * agent reports HTTP spans with no queries under them, which reads like an app
 * that makes no database calls rather than like a broken agent.
 *
 * Auto-resolution stays as a fallback for single-package apps, where it is
 * correct and saves the caller a line.
 */
function tryInstrumentPg(config) {
  const opts = {
    measureBytes: config.measurePayloadBytes,
    capturePlans: config.capturePlans,
  }

  if (config.pg) {
    const target = config.pg.Client ? config.pg : { Client: config.pg }
    if (!target.Client?.prototype?.query) {
      config.onWarn(
        'sixty: the `pg` passed to init() has no Client.prototype.query — ' +
          'pass the module itself, as in `import pg from "pg"; init({ pg })`.'
      )
      return false
    }
    return instrumentPg(target, opts)
  }

  const require = createRequire(process.cwd() + '/')
  for (const id of ['pg', 'pg/lib/client.js']) {
    try {
      const mod = require(id)
      const target = id === 'pg' ? mod : { Client: mod }
      if (instrumentPg(target, opts)) return true
    } catch {
      /* not installed, or not resolvable from here */
    }
  }
  return false
}

/**
 * Instrument mysql2, on the same terms as pg: the module the application loaded
 * if it hands one over, otherwise whatever resolves from its own directory.
 *
 * `Connection.prototype` is the whole surface — pools and the promise wrapper
 * both go through it — so there is one thing to find and no second guess if it
 * is missing.
 */
function tryInstrumentMysql2(config) {
  const opts = {
    measureBytes: config.measurePayloadBytes,
    // Reuses the same switch as Postgres plan capture: both answer "may the
    // agent ask the database how it executed this", and an operator turning that
    // off means it for the whole install rather than per engine.
    digestStats: config.capturePlans,
    digestIntervalMs: config.digestIntervalMs,
    onWarn: config.onWarn,
  }

  if (config.mysql) {
    if (!config.mysql.Connection?.prototype?.query) {
      config.onWarn(
        'sixty: the `mysql` passed to init() has no Connection.prototype.query — ' +
          'pass the module itself, as in `import mysql from "mysql2"; init({ mysql })`.'
      )
      return false
    }
    return instrumentMysql2(config.mysql, opts)
  }

  const require = createRequire(process.cwd() + '/')
  for (const id of ['mysql2', 'mysql2/promise']) {
    try {
      // `mysql2/promise` re-exports the same Connection class the core module
      // owns, so either entry point reaches the prototype that matters.
      const mod = require(id)
      if (instrumentMysql2(mod, opts)) return true
    } catch {
      /* not installed, or not resolvable from here */
    }
  }
  return false
}

/**
 * Instrument the MongoDB driver.
 *
 * `Collection.prototype` is the surface, and Mongoose drives the same collection
 * objects underneath its models — so a Mongoose application is covered by
 * patching the driver it already depends on, with nothing Mongoose-specific here.
 */
function tryInstrumentMongodb(config) {
  const opts = { measureBytes: config.measurePayloadBytes }

  if (config.mongodb) {
    if (!config.mongodb.Collection?.prototype?.find) {
      config.onWarn(
        'sixty: the `mongodb` passed to init() has no Collection.prototype.find — ' +
          'pass the module itself, as in `import mongodb from "mongodb"; init({ mongodb })`.'
      )
      return false
    }
    return instrumentMongodb(config.mongodb, opts)
  }

  try {
    const require = createRequire(process.cwd() + '/')
    return instrumentMongodb(require('mongodb'), opts)
  } catch {
    return false
  }
}

/**
 * Instrument postgres.js.
 *
 * Unlike every other client here, the class to patch is not reachable from the
 * module — `postgres(url)` returns a closure, and the Query class it builds is
 * private. An instance is the only way in, so the application's own handle is
 * the good path:
 *
 *   const sql = postgres(process.env.DATABASE_URL)
 *   init({ postgresJs: sql })
 *
 * Failing that, we construct a handle of our own purely to reach the class.
 * That allocates a connection pool and never uses it: postgres.js does not
 * connect until a query runs, and this one never runs a query. It is still the
 * fallback rather than the default, because under pnpm the copy that resolves
 * from here may not be the copy the application imported — and patching the
 * wrong copy fails silently, which is the failure mode worth avoiding.
 */
function tryInstrumentPostgresJs(config) {
  const opts = {
    measureBytes: config.measurePayloadBytes,
    capturePlans: config.capturePlans,
  }

  if (config.postgresJs) {
    if (typeof config.postgresJs !== 'function') {
      config.onWarn(
        'sixty: the `postgresJs` passed to init() is not a postgres.js handle — ' +
          'pass the value `postgres(...)` returned, not the module.'
      )
      return false
    }
    return instrumentPostgresJs(config.postgresJs, opts)
  }

  try {
    const require = createRequire(process.cwd() + '/')
    const mod = require('postgres')
    const postgres = mod?.default || mod
    if (typeof postgres !== 'function') return false
    return instrumentPostgresJs(postgres({ max: 1 }), opts)
  } catch {
    return false
  }
}

/**
 * Keep the full span tree when it is worth keeping. Aggregates already cover
 * "what happened"; exemplars exist to answer "show me one".
 */
function maybeKeepExemplar(span, exporter, config) {
  if (span.parent) return // only complete traces
  const isError = Boolean(span.error)
  const isSlow = span.duration > config.slowTraceMs
  if (!span.recording && !isError && !isSlow) return

  exporter.queueExemplar({
    traceId: span.traceId,
    startedAt: span.startWall,
    durationMs: span.duration,
    isError,
    reason: isError ? 'error' : isSlow ? 'slow' : 'sampled',
    rootKey: spanKey(span),
    spans: flatten(span),
  })
}

function flatten(span, out = [], parentId = null) {
  out.push({
    id: span.id,
    parentId,
    kind: span.kind,
    name: span.name,
    durationMs: round(span.duration),
    selfMs: round(selfTime(span)),
    dbCalls: span.dbCalls,
    dbRows: span.dbRows,
    attrs: span.attrs,
    error: span.error,
  })
  if (span.children) for (const c of span.children) flatten(c, out, span.id)
  return out
}

const round = (n) => Math.round(n * 1000) / 1000

function resolveConfig(options) {
  const env = process.env
  return {
    // The application's own database client. See tryInstrumentPg for why
    // passing these explicitly matters in a workspace.
    //
    // `pg` and `mysql` are modules; `postgresJs` is the handle `postgres(...)`
    // returned, because that library keeps the class we need to reach private.
    // Prisma is absent on purpose — see the instrumentPrisma export above.
    pg: options.pg ?? null,
    mysql: options.mysql ?? null,
    mongodb: options.mongodb ?? null,
    postgresJs: options.postgresJs ?? null,
    apiKey: options.apiKey ?? sixtyEnv('API_KEY') ?? null,
    endpoint: options.endpoint ?? sixtyEnv('ENDPOINT') ?? 'http://localhost:4319',
    service: options.service ?? sixtyEnv('SERVICE') ?? inferServiceName(),
    environment: options.environment ?? sixtyEnv('ENV') ?? env.NODE_ENV ?? 'development',
    // Release attribution is what makes deploy-anchored detection possible, so
    // we try hard to find one before giving up. Most PaaS providers set one of
    // these without the user doing anything.
    release:
      options.release ??
      sixtyEnv('RELEASE') ??
      env.VERCEL_GIT_COMMIT_SHA ??
      env.RENDER_GIT_COMMIT ??
      env.RAILWAY_GIT_COMMIT_SHA ??
      env.HEROKU_SLUG_COMMIT ??
      env.GITHUB_SHA ??
      env.FLY_MACHINE_VERSION ??
      env.SOURCE_VERSION ??
      '',
    // Number(undefined) is NaN, which ?? does not catch — coalesce before coercing.
    // Turns a captured stack frame into a link to the exact line as it was in
    // the release that ran. Picked up automatically on the platforms that
    // expose it, so most deployments need not set anything.
    repoUrl:
      options.repoUrl ??
      sixtyEnv('REPO_URL') ??
      (env.GITHUB_REPOSITORY ? `https://github.com/${env.GITHUB_REPOSITORY}` : '') ??
      '',
    flushIntervalMs: options.flushIntervalMs ?? sixtyEnvNumber('FLUSH_MS', 15_000),
    sampleRate: options.sampleRate ?? sixtyEnvNumber('SAMPLE_RATE', 0.05),
    slowTraceMs: options.slowTraceMs ?? 1000,
    measurePayloadBytes: options.measurePayloadBytes ?? true,
    // Read by both Postgres clients, so the answer to "does this install ask the
    // database for plans" is one value rather than one per driver.
    capturePlans: options.capturePlans ?? true,
    // How often MySQL is asked what it did. A minute is short enough to notice a
    // deploy and long enough that the question costs nothing.
    digestIntervalMs: options.digestIntervalMs ?? sixtyEnvNumber('DIGEST_INTERVAL_MS', 60_000),
    ignoreUrls: options.ignoreUrls ?? [/^\/_next\//, /^\/static\//, /favicon\.ico$/, /^\/health/],
    debug: options.debug ?? sixtyEnv('DEBUG') === '1',
    onWarn: options.onWarn ?? ((msg) => console.warn(msg)),
  }
}

function inferServiceName() {
  try {
    const require = createRequire(process.cwd() + '/')
    return require('./package.json').name || 'unknown-service'
  } catch {
    return 'unknown-service'
  }
}
