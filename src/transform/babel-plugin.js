/**
 * Babel plugin: wrap exported functions so they emit spans.
 *
 * Deliberately Babel and not a native SWC plugin. SWC plugins are WASM
 * artifacts version-coupled to the exact SWC inside a given Next.js release;
 * they break on framework upgrades, and a customer whose build breaks because
 * they bumped Next will uninstall us that afternoon. A Babel/AST pass runs
 * everywhere (webpack, vite, rollup, esbuild via unplugin) and degrades to
 * "did nothing" rather than "build failed".
 *
 * ── Transform strategy ────────────────────────────────────────────────────
 *
 * For function declarations we append a reassignment rather than rewriting the
 * declaration into a const:
 *
 *     export async function getUserOrders(id) { ... }
 *     getUserOrders = __drift_wrap("services/orders.getUserOrders", {...}, getUserOrders)
 *
 * This matters. Rewriting to `export const` would destroy hoisting, and any
 * module that calls a function above its own definition — legal, common, and
 * entirely the user's business — would start throwing TDZ errors that we
 * caused. Function declarations create *mutable* bindings, and ES module live
 * bindings propagate the reassignment to importers, so this form keeps
 * hoisting intact while still instrumenting the exported value.
 *
 * The worst case of this approach is a call that lands between the declaration
 * and the reassignment during module evaluation: it runs untraced. Missing one
 * startup call is an acceptable price for never breaking a build.
 */

import path from 'node:path'

const DEFAULT_EXCLUDE = [
  /node_modules/,
  /\.next[/\\]/,
  /\.test\.[jt]sx?$/,
  /\.spec\.[jt]sx?$/,
  /__tests__/,
  /\.d\.ts$/,
]

export default function driftBabelPlugin(babel, options = {}) {
  const { types: t } = babel
  const {
    root = process.cwd(),
    include = [],
    exclude = [],
    includeSync = false,
    runtimeModule = '@sixty-sh/node',
  } = options

  const excludePatterns = [...DEFAULT_EXCLUDE, ...exclude.map(toRegExp)]
  const includePatterns = include.map(toRegExp)

  return {
    name: 'drift-instrument-functions',
    visitor: {
      Program: {
        enter(path, state) {
          const filename = state.filename || state.file?.opts?.filename || ''
          state.driftSkip = !shouldInstrumentFile(filename, includePatterns, excludePatterns)
          state.driftWrapped = 0
          state.driftModule = moduleName(filename, root)
          // The label and the path are not the same string. `driftModule` is
          // the operation name ("services/orders"), which drops the extension
          // and the leading src/ because those are noise in a feed. A code link
          // needs the opposite: the real path, as the repository spells it.
          state.driftFile = relativeFile(filename, root)
          state.driftLocal = null
        },
        exit(path, state) {
          if (!state.driftWrapped) return
          // Inject the runtime import only when we actually used it.
          const decl = t.importDeclaration(
            [t.importSpecifier(t.cloneNode(state.driftLocal), t.identifier('wrap'))],
            t.stringLiteral(runtimeModule)
          )
          path.unshiftContainer('body', decl)
        },
      },

      // export async function foo() {}
      ExportNamedDeclaration(path, state) {
        if (state.driftSkip) return
        const decl = path.node.declaration
        if (!t.isFunctionDeclaration(decl) || !decl.id) return
        if (!isEligible(decl, includeSync) || hasIgnoreComment(path.node, decl)) return

        const name = `${state.driftModule}.${decl.id.name}`
        const assign = buildReassign(t, state, decl.id, name, decl.loc, state.driftFile)
        path.insertAfter(assign)
        state.driftWrapped++
      },

      // export const foo = async () => {} / async function () {}
      VariableDeclarator(path, state) {
        if (state.driftSkip) return
        const init = path.node.init
        if (!t.isArrowFunctionExpression(init) && !t.isFunctionExpression(init)) return
        if (!t.isIdentifier(path.node.id)) return
        if (!isEligible(init, includeSync)) return

        // only exported bindings
        const declPath = path.parentPath
        const stmt = declPath.parentPath
        if (!stmt || !stmt.isExportNamedDeclaration()) return
        if (hasIgnoreComment(stmt.node, path.node)) return

        const name = `${state.driftModule}.${path.node.id.name}`
        path.get('init').replaceWith(
          buildWrapCall(t, state, init, name, init.loc, state.driftFile)
        )
        state.driftWrapped++
      },

      // export default async function () {}
      ExportDefaultDeclaration(path, state) {
        if (state.driftSkip) return
        const decl = path.node.declaration
        const isFn =
          t.isFunctionDeclaration(decl) ||
          t.isFunctionExpression(decl) ||
          t.isArrowFunctionExpression(decl)
        if (!isFn || !isEligible(decl, includeSync)) return
        if (hasIgnoreComment(path.node, decl)) return

        const name = `${state.driftModule}.${decl.id?.name || 'default'}`
        // A default-exported FunctionDeclaration must become an expression.
        const expr = t.isFunctionDeclaration(decl)
          ? t.functionExpression(decl.id, decl.params, decl.body, decl.generator, decl.async)
          : decl
        path.node.declaration = buildWrapCall(t, state, expr, name, decl.loc, state.driftFile)
        state.driftWrapped++
      },
    },
  }
}

/** Ensure a module-unique local identifier for the runtime import. */
function runtimeLocal(t, state) {
  if (!state.driftLocal) {
    state.driftLocal = state.file.path.scope.generateUidIdentifier('drift_wrap')
  }
  return t.cloneNode(state.driftLocal)
}

function buildWrapCall(t, state, fnExpr, name, loc, file) {
  return t.callExpression(runtimeLocal(t, state), [
    t.stringLiteral(name),
    t.objectExpression([
      t.objectProperty(t.identifier('file'), t.stringLiteral(file)),
      t.objectProperty(t.identifier('line'), t.numericLiteral(loc?.start?.line ?? 0)),
    ]),
    fnExpr,
  ])
}

function buildReassign(t, state, id, name, loc, file) {
  return t.expressionStatement(
    t.assignmentExpression(
      '=',
      t.cloneNode(id),
      buildWrapCall(t, state, t.cloneNode(id), name, loc, file)
    )
  )
}

/**
 * Selection heuristic. Instrumenting every function is not a feature — it is
 * overhead with no signal. Async functions are where I/O, and therefore drift,
 * lives. Sync functions are opt-in because a wrapper around a 40ns pure
 * function costs more than the function.
 */
function isEligible(fn, includeSync) {
  // Generators first: an async generator is both `async` and `generator`, and
  // wrapping one is actively wrong. It returns an async-iterator object rather
  // than a promise, so the span would close the moment the generator was
  // created, timing "how long until the caller got an iterator" instead of the
  // work. Streaming functions need their own span model; until then, skip.
  if (fn.generator) return false
  if (fn.async) return true
  return Boolean(includeSync)
}

function hasIgnoreComment(...nodes) {
  for (const node of nodes) {
    const comments = [...(node?.leadingComments || []), ...(node?.trailingComments || [])]
    if (comments.some((c) => /@sixty-ignore/.test(c.value))) return true
  }
  return false
}

function shouldInstrumentFile(filename, includePatterns, excludePatterns) {
  if (!filename) return false
  if (!/\.[cm]?[jt]sx?$/.test(filename)) return false
  if (excludePatterns.some((re) => re.test(filename))) return false
  if (includePatterns.length > 0) return includePatterns.some((re) => re.test(filename))
  return true
}

/** "src/services/orders.js" under root -> "services/orders" */
/** Repo-relative path, extension intact — what a GitHub link needs. */
function relativeFile(filename, root) {
  const absRoot = path.resolve(root)
  const rel = filename.startsWith(absRoot) ? filename.slice(absRoot.length) : filename
  return rel.replace(/^[/\\]/, '').replace(/\\/g, '/')
}

function moduleName(filename, root) {
  // Babel always hands us an absolute filename, so a relative `root` (".",
  // "./app") would never match and every operation would be named by its full
  // path on the build machine — leaking directory structure and fragmenting
  // identity across machines.
  const absRoot = path.resolve(root)
  let rel = filename.startsWith(absRoot) ? filename.slice(absRoot.length) : filename
  rel = rel.replace(/^[/\\]/, '').replace(/\\/g, '/')
  rel = rel.replace(/^(src|app|lib|dist)\//, '')
  return rel.replace(/\.[cm]?[jt]sx?$/, '')
}

function toRegExp(p) {
  if (p instanceof RegExp) return p
  // glob-lite: ** -> .*, * -> [^/]*
  const escaped = String(p)
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '\x00')
    .replace(/\*/g, '[^/]*')
    .replace(/\x00/g, '.*')
  return new RegExp(escaped)
}
