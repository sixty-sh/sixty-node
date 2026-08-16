/**
 * Outbound HTTP: the calls your service makes to somebody else's.
 *
 * ── Why this is the missing half ──────────────────────────────────────────
 *
 * Inbound instrumentation says a request took 900ms. The pg instrumentation
 * says its queries took 40ms. For a service that is substantially an aggregator
 * of other people's APIs, the remaining 860ms is usually not your code at all —
 * it is an upstream that got slow, or started returning ten times the payload —
 * and with no span for it the time lands in `self_latency`, which reads as "your
 * own code regressed". That is worse than a blind spot: it is a confident,
 * wrong answer.
 *
 * With these spans the attribution is right, and an upstream that doubled its
 * latency shows up as exactly that.
 *
 * ── Why fetch and http.request are both patched ───────────────────────────
 *
 * Node's `fetch` is undici and does NOT go through `http.request`, so patching
 * the classic client misses every `await fetch(...)` in a modern codebase —
 * which today is most of them. Patching only fetch misses axios, node-fetch and
 * got, which still use the classic path. Neither alone is coverage.
 *
 * ── The security boundary ─────────────────────────────────────────────────
 *
 * Query strings on outbound calls routinely carry credentials: `?api_key=...`,
 * `?token=...`, signed URLs. The query is dropped in full before anything is
 * recorded — not redacted key by key, because a per-parameter allowlist is a
 * decision you have to get right every time and dropping everything is a
 * decision you get right once. The path is templated for the same reason it is
 * on the inbound side: an id in a path would otherwise mint an operation per id.
 */

import http from 'node:http'
import https from 'node:https'
import { KIND, startSpan, endSpan, emitSpan, currentSpan } from '../tracer.js'
import { templatePath } from '../fingerprint.js'

let patched = false

/**
 * @param {object} opts
 * @param {(url: string) => boolean} [opts.shouldIgnore]
 * @returns {boolean} whether anything was instrumented
 */
export function instrumentOutbound({ shouldIgnore = () => false } = {}) {
  if (patched) return false
  patched = true

  const fetchDone = patchFetch(shouldIgnore)
  const clientDone = patchClientRequest(shouldIgnore)
  return fetchDone || clientDone
}

/**
 * A span is only worth creating inside a request or a traced function.
 *
 * An outbound call at the top level of a process — a startup config fetch, a
 * cron tick — has nothing to be attributed to, and the point of these spans is
 * attribution. Recording them anyway would add operations that no parent
 * explains.
 */
function shouldRecord() {
  return currentSpan() !== null
}

function describe(rawUrl, method) {
  const url = new URL(rawUrl)
  // Query dropped entirely: it is where credentials live.
  const name = `${String(method || 'GET').toUpperCase()} ${url.host}${templatePath(url.pathname)}`
  return { name, host: url.host }
}

function patchFetch(shouldIgnore) {
  const original = globalThis.fetch
  if (typeof original !== 'function') return false

  globalThis.fetch = function fetch(input, init) {
    let span = null
    try {
      const raw = typeof input === 'string' ? input : input?.url
      const method = init?.method || (typeof input === 'object' ? input?.method : null) || 'GET'
      if (raw && shouldRecord() && !shouldIgnore(raw)) {
        const { name, host } = describe(raw, method)
        span = startSpan({ kind: KIND.HTTP, name, attrs: { direction: 'outbound', host } })
      }
    } catch {
      // A URL we cannot parse is not a reason to fail the call.
      span = null
    }

    if (!span) return original.call(this, input, init)

    let result
    try {
      result = original.call(this, input, init)
    } catch (err) {
      finish(span, null, err)
      throw err
    }

    return result.then(
      (res) => {
        finish(span, res, null)
        return res
      },
      (err) => {
        finish(span, null, err)
        throw err
      }
    )
  }
  return true
}

/**
 * Record the outcome without touching the body.
 *
 * Reading or cloning the response to measure it would buffer a stream the
 * application may want to consume lazily, and could change the memory profile
 * of a large download. `content-length` is free when the server sends it and
 * absent when it does not, which is the right trade for a passive observer.
 */
function finish(span, res, err) {
  try {
    if (res) {
      span.attrs.status = res.status
      const len = Number(res.headers?.get?.('content-length'))
      if (Number.isFinite(len) && len >= 0) span.attrs.bytes = len
    }
    // A 5xx is the upstream failing; a 4xx is usually us asking wrongly. Both
    // are errors for the purpose of an error rate, and neither rejects a fetch,
    // so without this an upstream outage reads as a run of fast, healthy calls.
    const failed = err || (res && res.status >= 400)
    endSpan(span, failed ? err || new Error(`HTTP ${res.status}`) : undefined)
    emitSpan(span)
  } catch {
    /* telemetry must never surface as an application error */
  }
}

function patchClientRequest(shouldIgnore) {
  let any = false
  for (const mod of loadHttpModules()) {
    const original = mod.request
    if (typeof original !== 'function') continue

    mod.request = function request(...args) {
      let span = null
      try {
        const raw = urlFromClientArgs(args, mod.globalAgent?.protocol)
        if (raw && shouldRecord() && !shouldIgnore(raw)) {
          const method = (typeof args[0] === 'object' ? args[0]?.method : null) ||
            (typeof args[1] === 'object' ? args[1]?.method : null) || 'GET'
          const { name, host } = describe(raw, method)
          span = startSpan({ kind: KIND.HTTP, name, attrs: { direction: 'outbound', host } })
        }
      } catch {
        span = null
      }

      const req = original.apply(this, args)
      if (!span) return req

      req.once('response', (res) => {
        try {
          span.attrs.status = res.statusCode
          const len = Number(res.headers?.['content-length'])
          if (Number.isFinite(len) && len >= 0) span.attrs.bytes = len
          const failed = res.statusCode >= 400
          endSpan(span, failed ? new Error(`HTTP ${res.statusCode}`) : undefined)
          emitSpan(span)
        } catch {
          /* ignore */
        }
      })
      req.once('error', (err) => {
        try {
          endSpan(span, err)
          emitSpan(span)
        } catch {
          /* ignore */
        }
      })
      return req
    }
    any = true
  }
  return any
}

function loadHttpModules() {
  // Both, because https.request does not delegate to http.request — patching
  // one leaves the other completely uncovered, and outbound calls are
  // overwhelmingly https.
  return [http, https]
}

/** `request(url[, options])`, `request(options)`, or `request(url, options)`. */
function urlFromClientArgs(args, defaultProtocol = 'http:') {
  const [first, second] = args
  if (typeof first === 'string') return first
  if (first instanceof URL) return first.href

  const opts = typeof first === 'object' && first ? first : typeof second === 'object' ? second : null
  if (!opts) return null
  const protocol = opts.protocol || defaultProtocol
  const host = opts.host || opts.hostname || 'localhost'
  const port = opts.port ? `:${opts.port}` : ''
  const path = opts.path || '/'
  return `${protocol}//${host}${port}${path}`
}

/** Exported for tests. */
export function resetOutboundInstrumentation(originalFetch) {
  patched = false
  if (originalFetch) globalThis.fetch = originalFetch
}
