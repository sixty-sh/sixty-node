/**
 * Node's span context.
 *
 * `AsyncLocalStorage` tracks causality through every async hop exactly — across
 * awaits, callbacks, timers, and concurrent requests in flight at the same
 * time. That last one is the reason this adapter exists: a server handles many
 * requests concurrently by definition, and the portable fallback in
 * `@sixty-sh/core/context` cannot tell two concurrent spans apart.
 *
 * Installing it is a side effect of importing this module, not something
 * `init()` does, so anything that reaches the tracer through this package gets
 * correct parenting whether or not the agent was ever initialised. Tests depend
 * on that, and so does any code that imports an instrumentation directly.
 *
 * The rest of the tracer is runtime-agnostic and re-exported unchanged.
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import { setContext } from '@sixty-sh/core/context'

const als = new AsyncLocalStorage()

/**
 * The Node context implementation. Exported as `storage` because that is what
 * it has always been called here, and the instrumentations use it directly to
 * bind a span across an emitter callback.
 */
export const storage = {
  current: () => als.getStore() || null,
  run: (span, fn) => als.run(span, fn),
}

setContext(storage)

export * from '@sixty-sh/core/tracer'
