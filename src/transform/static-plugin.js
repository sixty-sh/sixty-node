/**
 * Babel plugin: report defects, change nothing.
 *
 * Kept separate from the instrumentation plugin on purpose. That one rewrites
 * code and its failure mode is a broken build; this one only reads, and its
 * failure mode is a missing finding. Mixing them would mean a bug in a lint rule
 * could break someone's deploy, which is not a trade worth making for the
 * convenience of one fewer file.
 */

import path from 'node:path'
import { createLintVisitor } from './lint.js'
import { recordFinding, setManifestRoot } from './manifest.js'

const DEFAULT_EXCLUDE = [
  /node_modules/,
  /\.next[/\\]/,
  /\.test\.[jt]sx?$/,
  /\.spec\.[jt]sx?$/,
  /__tests__/,
  /\.stories\.[jt]sx?$/,
  /\.d\.ts$/,
]

export default function driftStaticPlugin(babel, options = {}) {
  const { root = process.cwd(), exclude = [], onFinding } = options
  const excludePatterns = [...DEFAULT_EXCLUDE, ...exclude.map(toRegExp)]

  setManifestRoot(root)

  const report = onFinding || recordFinding

  const visitor = createLintVisitor(babel, (finding) => {
    try {
      report(finding)
    } catch {
      /* a reporter that throws must not fail the build */
    }
  })

  return {
    name: 'drift-static-analysis',
    visitor: {
      Program: {
        enter(programPath, state) {
          const filename = state.filename || state.file?.opts?.filename || ''
          state.driftSkip = !filename || excludePatterns.some((re) => re.test(filename))
          // Repository-relative, because an absolute build path is meaningless to
          // a reader, cannot be turned into a commit link, and leaks the layout of
          // whatever machine ran the build.
          state.driftRelativeFile = filename
            ? path.relative(root, filename).split(path.sep).join('/')
            : ''
        },
      },
      JSXOpeningElement(nodePath, state) {
        if (state.driftSkip) return
        visitor.JSXOpeningElement(nodePath, state)
      },
      CallExpression(nodePath, state) {
        if (state.driftSkip) return
        visitor.CallExpression(nodePath, state)
      },
    },
  }
}

function toRegExp(pattern) {
  if (pattern instanceof RegExp) return pattern
  // Same glob-ish handling as the instrumentation plugin's options.
  return new RegExp(
    String(pattern)
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*\*/g, '.*')
      .replace(/(?<!\.)\*/g, '[^/]*')
  )
}
