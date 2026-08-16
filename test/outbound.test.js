/**
 * Outbound HTTP instrumentation.
 *
 * The cases that matter are the ones that would corrupt data rather than lose
 * it: a credential surviving into an operation name, an id minting an operation
 * per value, and the agent measuring its own telemetry.
 */

import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { instrumentOutbound, resetOutboundInstrumentation } from '../src/instrument/outbound.js'
import { setSpanSink, startSpan, endSpan, storage, KIND } from '../src/tracer.js'

const realFetch = globalThis.fetch
let spans = []

beforeEach(() => {
  spans = []
  resetOutboundInstrumentation(realFetch)
  setSpanSink((s) => spans.push(s))
})
afterEach(() => {
  resetOutboundInstrumentation(realFetch)
  setSpanSink(() => {})
})

/** Outbound spans only exist inside a parent; that is the whole point of them. */
function inRequest(fn) {
  const parent = startSpan({ kind: KIND.HTTP, name: 'GET /api/plan' })
  return storage.run(parent, async () => {
    const out = await fn()
    endSpan(parent)
    return { parent, out }
  })
}

async function withServer(handler, fn) {
  const server = createServer(handler)
  await new Promise((r) => server.listen(0, r))
  try {
    return await fn(`http://127.0.0.1:${server.address().port}`)
  } finally {
    server.close()
  }
}

test('a fetch inside a request becomes a child span', async () => {
  instrumentOutbound()
  await withServer(
    (req, res) => {
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': '17' })
      res.end('{"journeys":[1]}\n')
    },
    async (base) => {
      const { parent } = await inRequest(() => fetch(`${base}/v1/journeys`))

      const out = spans.find((s) => s.attrs.direction === 'outbound')
      assert.ok(out, 'an outbound span was emitted')
      assert.equal(out.parent, parent, 'attributed to the request that made it')
      assert.equal(out.attrs.status, 200)
      assert.equal(out.attrs.bytes, 17, 'size taken from content-length, not by reading the body')
      assert.ok(out.duration > 0)
      assert.ok(out.name.startsWith('GET 127.0.0.1'), out.name)
    }
  )
})

test('credentials in the query string never reach an operation name', async () => {
  instrumentOutbound()
  await withServer(
    (req, res) => res.end('{}'),
    async (base) => {
      await inRequest(() =>
        fetch(`${base}/v1/coverage?api_key=SECRET-abc123&token=hunter2&from=48.8,2.3`)
      )
      const out = spans.find((s) => s.attrs.direction === 'outbound')
      for (const secret of ['SECRET-abc123', 'hunter2', 'api_key', 'token']) {
        assert.ok(!out.name.includes(secret), `leaked ${secret} in ${out.name}`)
      }
      assert.ok(out.name.endsWith('/v1/coverage'), out.name)
    }
  )
})

test('ids in the path collapse, so one upstream endpoint is one operation', async () => {
  instrumentOutbound()
  await withServer(
    (req, res) => res.end('{}'),
    async (base) => {
      await inRequest(() => fetch(`${base}/v1/stops/71801/departures`))
      await inRequest(() => fetch(`${base}/v1/stops/79400/departures`))
      const names = new Set(
        spans.filter((s) => s.attrs.direction === 'outbound').map((s) => s.name)
      )
      assert.equal(names.size, 1, 'two ids produced ' + names.size + ' operations: ' + [...names])
      assert.ok([...names][0].endsWith('/v1/stops/:id/departures'), [...names][0])
    }
  )
})

test('an upstream 5xx is an error, even though fetch resolves', async () => {
  instrumentOutbound()
  await withServer(
    (req, res) => {
      res.writeHead(503)
      res.end('upstream down')
    },
    async (base) => {
      await inRequest(() => fetch(`${base}/v1/journeys`))
      const out = spans.find((s) => s.attrs.direction === 'outbound')
      assert.equal(out.attrs.status, 503)
      assert.ok(out.error, 'a 503 must count as an error or an outage reads as healthy traffic')
    }
  )
})

test('the collector is never instrumented', async () => {
  // The exporter flushes with fetch. Measuring that would make the agent report
  // its own reporting, and then report that.
  await withServer(
    (req, res) => res.end('{"ok":true}'),
    async (base) => {
      instrumentOutbound({ shouldIgnore: (url) => url.startsWith(base) })
      await inRequest(() => fetch(`${base}/v1/ingest`))
      assert.equal(
        spans.filter((s) => s.attrs.direction === 'outbound').length,
        0,
        'the agent measured its own telemetry'
      )
    }
  )
})

test('calls outside any request are not recorded', async () => {
  // A startup config fetch has nothing to be attributed to, and attribution is
  // the entire reason these spans exist.
  instrumentOutbound()
  await withServer(
    (req, res) => res.end('{}'),
    async (base) => {
      await fetch(`${base}/v1/config`)
      assert.equal(spans.filter((s) => s.attrs.direction === 'outbound').length, 0)
    }
  )
})

test('the response passes through untouched', async () => {
  instrumentOutbound()
  await withServer(
    (req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"journeys":[1,2,3]}')
    },
    async (base) => {
      const { out } = await inRequest(async () => {
        const res = await fetch(`${base}/v1/journeys`)
        return res.json()
      })
      assert.deepEqual(out, { journeys: [1, 2, 3] }, 'the body is still readable by the app')
    }
  )
})

test('a transport failure is recorded and still thrown', async () => {
  instrumentOutbound()
  await assert.rejects(() =>
    inRequest(() => fetch('http://127.0.0.1:1/v1/journeys'))
  )
  const out = spans.find((s) => s.attrs.direction === 'outbound')
  assert.ok(out?.error, 'the failure was recorded')
})
