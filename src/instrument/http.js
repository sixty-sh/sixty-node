/**
 * Inbound HTTP instrumentation.
 *
 * Patches http.Server request handling rather than any one framework, so
 * express / fastify / koa / bare node all work with no adapter. Where a
 * framework exposes a route pattern we upgrade the span name after the fact
 * (see `setRoute`) — a real pattern always beats our path heuristic.
 */

import http from 'node:http'
import https from 'node:https'
import { KIND, startSpan, endSpan, storage, currentSpan, emitSpan } from '../tracer.js'
import { templatePath } from '../fingerprint.js'

let patched = false

export function instrumentHttp({ shouldIgnore } = {}) {
  if (patched) return false

  for (const mod of [http, https]) {
    const originalEmit = mod.Server.prototype.emit
    mod.Server.prototype.emit = function emit(event, ...args) {
      if (event !== 'request') return originalEmit.apply(this, [event, ...args])

      const [req, res] = args
      const url = req.url || '/'
      if (shouldIgnore && shouldIgnore(url)) {
        return originalEmit.apply(this, [event, ...args])
      }

      const span = startSpan({
        kind: KIND.HTTP,
        name: `${req.method} ${templatePath(url)}`,
        attrs: { method: req.method },
      })
      // Head sampling decides whether an *uneventful* trace is retained.
      // Errors and slow outliers are kept regardless, decided at finish time.
      span.recording = shouldRecord()

      req.__driftSpan = span
      res.__driftSpan = span

      let finished = false
      const finish = () => {
        if (finished) return
        finished = true
        span.attrs.status = res.statusCode
        const len = res.getHeader?.('content-length')
        if (len) span.attrs.bytes = Number(len) || undefined
        const err = res.statusCode >= 500 ? new Error(`HTTP ${res.statusCode}`) : null
        endSpan(span, err)
        emitSpan(span)
      }
      res.on('finish', finish)
      res.on('close', finish)

      return storage.run(span, () => originalEmit.apply(this, [event, ...args]))
    }
  }

  patched = true
  return true
}

/**
 * Upgrade the current request's span to a framework-supplied route pattern.
 * Called by adapters; also safe for users to call directly.
 */
export function setRoute(route) {
  const span = currentSpan()
  if (!span) return
  const root = span.root
  if (root && root.kind === KIND.HTTP && typeof route === 'string' && route) {
    root.name = `${root.attrs.method} ${route}`
  }
}

// Sampling decision for exemplar capture. Aggregate metrics are recorded for
// every request regardless; this only controls whether we retain the full span
// tree. Errors and slow outliers are force-kept later, in index.js.
let sampleRate = 0.05
export function setSampleRate(rate) {
  sampleRate = Math.max(0, Math.min(1, rate))
}
function shouldRecord() {
  return Math.random() < sampleRate
}

export function resetHttpInstrumentation() {
  patched = false
}
