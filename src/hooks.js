/**
 * Module load hook: instrument functions in a backend that has no build step.
 *
 * ── Why this exists ───────────────────────────────────────────────────────
 *
 * The Babel transform in ./transform is a bundler plugin. That covers Next,
 * Vite, webpack and anything else that bundles — which is every frontend and
 * roughly no backend. A typical Node API runs its source directly under `tsx`
 * or `ts-node`, or is already plain JavaScript, and never invokes a bundler at
 * all. On those services the transform simply never ran, so the agent recorded
 * HTTP spans and database spans and nothing in between: you could see that a
 * request took 900ms and that its queries took 40ms, and nothing whatsoever
 * about the 860ms in the middle.
 *
 * Node's own loader chain is the equivalent hook for a service with no build.
 * Same Babel plugin, same emitted `wrap()` calls, applied as modules load.
 *
 * ── Ordering ──────────────────────────────────────────────────────────────
 *
 * This hook receives the file before tsx transpiles it, so what arrives is the
 * original TypeScript — verified, not assumed: the first run against a .ts file
 * failed on `Unexpected reserved word 'interface'`.
 *
 * So it parses TypeScript itself (the syntax is built into Babel's parser; no
 * extra dependency) and emits TypeScript back for tsx to transpile downstream.
 * The alternative was to rely on registration order putting us after tsx, which
 * is exactly the kind of assumption that works on one machine and breaks on the
 * next Node release. Parsing the syntax we are actually handed depends on
 * nothing.
 *
 * ── Source maps ───────────────────────────────────────────────────────────
 *
 * Wrapping appends a statement after each declaration, so every later line
 * shifts, and a shifted line number is not cosmetic here: stack.js captures a
 * frame per operation and the UI links it to a line on GitHub. An uncorrected
 * map points at the wrong code with total confidence, which is worse than not
 * linking at all. Any inline map on the input is chained through, and an inline
 * map is emitted for whatever runs after us.
 */

import { transformAsync } from '@babel/core'
import driftBabelPlugin from './transform/babel-plugin.js'

const SKIP = /node_modules|[/\\]\.next[/\\]|\.d\.ts$/
const CODE = /\.[cm]?[jt]sx?(\?|$)/

let options = {}
let warned = false

export async function initialize(data) {
  options = data || {}
}

export async function load(url, context, nextLoad) {
  const result = await nextLoad(url, context)

  if (!shouldTransform(url, result)) return result

  const source = typeof result.source === 'string'
    ? result.source
    : Buffer.from(result.source).toString('utf8')

  // Cheap reject before paying for a parse. A file with no exported function
  // has nothing for this plugin to wrap, and most files in a codebase do not.
  if (!/export\s+(default\s+)?(async|const|let|var|function)/.test(source)) return result
  if (!options.includeSync && !/async/.test(source)) return result

  try {
    const out = await transformAsync(source, {
      filename: fileFor(url),
      babelrc: false,
      configFile: false,
      sourceType: 'module',
      inputSourceMap: inlineMapOf(source) ?? false,
      sourceMaps: 'inline',
      parserOpts: { plugins: syntaxFor(url) },
      plugins: [[driftBabelPlugin, options]],
    })
    if (!out?.code) return result
    return { ...result, source: out.code }
  } catch (err) {
    // A file this cannot parse is a file that runs untransformed. The agent is
    // not worth breaking someone's server over, and a partial trace is a real
    // product while a service that will not boot is not.
    //
    // Silently, though, is how a bug in the plugin itself looks exactly like a
    // service with no functions to instrument — an empty feed either way, with
    // nothing to distinguish "nothing to report" from "reporting is broken".
    // Once per process, on stderr, is enough to tell those apart.
    if (!warned) {
      warned = true
      console.warn(`sixty: could not instrument ${fileFor(url)} (${err.message}); it runs untraced`)
    }
    return result
  }
}

/**
 * Parser syntax for the extension in hand. These names are Babel's own parser
 * plugins rather than transform plugins: they let it read the syntax without
 * compiling it away, which is what we want — the tool downstream is the one
 * that should decide how TypeScript becomes JavaScript.
 */
function syntaxFor(url) {
  const path = url.split('?')[0]
  if (path.endsWith('.tsx')) return ['typescript', 'jsx']
  if (path.endsWith('.ts') || path.endsWith('.mts') || path.endsWith('.cts')) return ['typescript']
  if (path.endsWith('.jsx')) return ['jsx']
  return []
}

function shouldTransform(url, result) {
  if (result.format !== 'module') return false
  if (!url.startsWith('file:')) return false
  if (!CODE.test(url) || SKIP.test(url)) return false
  return result.source != null
}

/** file:// URL -> path, for the plugin's include/exclude matching and span names. */
function fileFor(url) {
  try {
    return decodeURIComponent(new URL(url).pathname)
  } catch {
    return url
  }
}

const INLINE_MAP = /\/\/# sourceMappingURL=data:application\/json[^,]*base64,([A-Za-z0-9+/=]+)/

/** tsx and ts-node inline their maps; without this the chain breaks at us. */
function inlineMapOf(source) {
  const m = INLINE_MAP.exec(source)
  if (!m) return null
  try {
    return JSON.parse(Buffer.from(m[1], 'base64').toString('utf8'))
  } catch {
    return null
  }
}
