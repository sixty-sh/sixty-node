/**
 * Build-tool bindings for the instrumentation transform.
 *
 *   // next.config.js
 *   const { withSixty } = require('@sixty-sh/node/transform')
 *   module.exports = withSixty({ /* next config *\/ })
 *
 *   // vite.config.js
 *   import { drift } from '@sixty-sh/node/transform'
 *   export default { plugins: [drift()] }
 *
 * One unplugin factory covers webpack / vite / rollup / esbuild / rspack.
 */

import { createUnplugin } from 'unplugin'
import { transformAsync } from '@babel/core'
import driftBabelPlugin from './babel-plugin.js'
import driftStaticPlugin from './static-plugin.js'

const DEFAULT_ID_FILTER = /\.[cm]?[jt]sx?$/

export const unpluginFactory = (options = {}) => ({
  name: 'drift',
  enforce: 'pre',

  transformInclude(id) {
    if (!DEFAULT_ID_FILTER.test(id)) return false
    if (id.includes('node_modules')) return false
    return true
  },

  async transform(code, id) {
    // Two independent decisions, because the two passes want different files.
    //
    // Instrumentation wants exported async functions. Static analysis wants JSX
    // and hooks — and a React component file very often contains no `async` at
    // all, so the instrumentation pre-filter would skip exactly the files the
    // lint rules exist for. Sharing one filter silently disabled half of this.
    const wantWrap =
      !options.staticOnly &&
      /export\s+(default\s+)?(async|const|let|var|function)/.test(code) &&
      (/async/.test(code) || options.includeSync)

    const wantLint =
      options.static !== false &&
      (/<[A-Za-z][\w.]*[\s/>]/.test(code) || /use(?:Layout)?Effect\s*\(/.test(code))

    if (!wantWrap && !wantLint) return null

    try {
      const result = await transformAsync(code, {
        filename: id,
        babelrc: false,
        configFile: false,
        sourceMaps: true,
        parserOpts: {
          sourceType: 'module',
          plugins: [
            'jsx',
            'importMeta',
            'topLevelAwait',
            ...(/\.tsx?$/.test(id) ? ['typescript'] : []),
            ...(/\.tsx$/.test(id) ? ['jsx'] : []),
          ],
        },
        plugins: [
          ...(wantWrap ? [[driftBabelPlugin, options]] : []),
          ...(wantLint ? [[driftStaticPlugin, options]] : []),
        ],
      })
      // The lint pass emits no code, so an unchanged result is the expected
      // outcome on a file that was only linted. Returning null keeps the
      // original source and its sourcemap untouched.
      if (!result?.code || result.code === code) return null
      return { code: result.code, map: result.map }
    } catch (err) {
      // Never fail a build because instrumentation could not parse a file.
      // Losing visibility into one module is recoverable; a broken build is not.
      if (options.debug) {
        console.warn(`sixty: skipped ${id} (${err.message})`)
      }
      return null
    }
  },
})

export const unplugin = createUnplugin(unpluginFactory)

export const drift = unplugin.vite
export const driftVite = unplugin.vite
export const driftRollup = unplugin.rollup
export const driftWebpack = unplugin.webpack
export const driftEsbuild = unplugin.esbuild

/** Next.js convenience wrapper. */
export function withSixty(nextConfig = {}, options = {}) {
  return {
    ...nextConfig,
    webpack(config, ctx) {
      config.plugins = config.plugins || []
      if (ctx.isServer) {
        // Span instrumentation, server bundles only: client-side function timing
        // is a different product and instrumenting it here would ship the agent
        // to the browser.
        config.plugins.push(unplugin.webpack(options))
      } else if (options.static !== false) {
        // The client bundle is linted but never instrumented. It has to be
        // linted, because dead buttons and effect loops live in client
        // components by definition — a server-only pass would find none of them.
        // `staticOnly` is what guarantees no wrapping code reaches the browser.
        config.plugins.push(unplugin.webpack({ ...options, staticOnly: true }))
      }
      return typeof nextConfig.webpack === 'function'
        ? nextConfig.webpack(config, ctx)
        : config
    },
  }
}

export { default as driftBabelPlugin } from './babel-plugin.js'

// Published under this name before the rename, and imported by config files we
// do not control. See the note in @sixty-sh/supabase for why it stays.
export { withSixty as withDrift }
