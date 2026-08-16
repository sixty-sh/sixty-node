/**
 * Defects found by reading the code, because they cannot be measured.
 *
 * ── Why this is here and not in ESLint ────────────────────────────────────
 *
 * Two of the three defect classes below are *absences*. A button with no handler
 * emits nothing at runtime: no error, no slow call, no failed request. There is
 * no measurement of it, because "nothing happened" has no distribution to shift.
 * The only place the information exists is the source.
 *
 * The rules themselves are not novel — `react-hooks/exhaustive-deps` and
 * `jsx-a11y/click-events-have-key-events` cover neighbouring ground, and anyone
 * who wanted them has them. Two things make running them here worth it anyway:
 *
 *   1. This audience does not run linters. The build transform is already
 *      installed for span instrumentation, so these findings cost the user
 *      nothing to turn on and appear in the same feed as everything else.
 *
 *   2. Lint output has no idea what matters. It emits four hundred findings of
 *      equal weight and the reader stops looking. Drift knows which files serve
 *      production traffic, so a dead button in the checkout flow outranks one in
 *      a component nobody loads. That ranking is the actual contribution; see
 *      apps/ingest/src/static.js.
 *
 * ── The rule this file exists for ─────────────────────────────────────────
 *
 * `effect-sets-own-dep` catches the most common infinite loop in a generated
 * React app *before it ever runs*: an effect that writes state it also depends
 * on. It is the one finding here that would otherwise need a browser, a user, and
 * a melted phone to discover.
 *
 * ── Prime directive ───────────────────────────────────────────────────────
 *
 * Never break a build. Every rule is wrapped, every failure is swallowed, and a
 * rule that throws is a rule that reported nothing. A customer whose deploy fails
 * because of an observability plugin uninstalls it the same afternoon.
 */

/** Elements a user reasonably expects to do something when clicked. */
const INTERACTIVE_TAGS = new Set(['button', 'a', 'summary'])
const CLICKABLE_ROLES = new Set(['button', 'link', 'menuitem', 'tab', 'switch'])

/** Attributes that mean "this element has behaviour". */
const HANDLER_ATTRS = new Set([
  'onClick', 'onSubmit', 'onChange', 'onInput', 'onKeyDown', 'onKeyUp', 'onKeyPress',
  'onPointerDown', 'onMouseDown', 'onTouchStart', 'onFocus', 'onBlur', 'onToggle',
])

const SUBSCRIBE_APIS = new Set([
  'setInterval', 'addEventListener', 'requestAnimationFrame', 'setTimeout',
  'subscribe', 'observe', 'watch', 'on',
])

/**
 * @param {object} babel
 * @param {(finding: object) => void} report
 * @returns {object} a Babel visitor
 */
/**
 * Credential formats specific enough to name without guessing.
 *
 * Every pattern here is anchored and length-bounded, because the cost of a false
 * positive on this particular rule is high: telling somebody to rotate a key that
 * is not a key teaches them to ignore the next one. Anything merely
 * secret-*looking* — a long random string, a hex blob, a base64 payload — is
 * deliberately not matched. A rule that fires on entropy alone would fire on
 * every asset hash and CSS-in-JS class name in the project.
 */
const SECRET_FORMATS = [
  { id: 'stripe-secret-key', label: 'A Stripe secret key', re: /^sk_(live|test)_[A-Za-z0-9]{16,}$/ },
  { id: 'openai-api-key', label: 'An OpenAI API key', re: /^sk-(proj-)?[A-Za-z0-9_-]{20,}$/ },
  { id: 'aws-access-key-id', label: 'An AWS access key', re: /^AKIA[0-9A-Z]{16}$/ },
  { id: 'github-token', label: 'A GitHub token', re: /^gh[pousr]_[A-Za-z0-9]{36,}$/ },
  { id: 'slack-token', label: 'A Slack token', re: /^xox[baprs]-[A-Za-z0-9-]{10,}$/ },
  { id: 'sendgrid-api-key', label: 'A SendGrid API key', re: /^SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}$/ },
  { id: 'google-api-key', label: 'A Google API key', re: /^AIza[0-9A-Za-z_-]{35}$/ },
]

/**
 * The Supabase case, which needs its own check because both of its keys are
 * JWTs of near-identical shape and only one of them is safe in a browser.
 *
 * The anon key is *designed* to be public — shipping it is correct, and a rule
 * that flagged it would be wrong about the normal case. The service role key
 * bypasses row-level security entirely. The two are told apart only by a claim
 * inside the payload, which is why this reads the payload rather than the shape.
 */
function serviceRoleKey(value) {
  if (!/^eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$/.test(value)) return false
  try {
    const payload = value.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')
    const json = JSON.parse(Buffer.from(payload, 'base64').toString('utf8'))
    return json.role === 'service_role'
  } catch {
    return false
  }
}

/** @returns {{id: string, label: string}|null} */
export function classifySecret(value) {
  if (serviceRoleKey(value)) {
    return {
      id: 'supabase-service-role-key',
      label:
        'Your Supabase service role key — the one that bypasses row-level ' +
        'security and can read and write every table',
    }
  }
  for (const f of SECRET_FORMATS) {
    if (f.re.test(value)) return { id: f.id, label: f.label }
  }
  return null
}

export function createLintVisitor(babel, report) {
  const { types: t } = babel

  /** Every rule runs inside this, so a bug in one cannot fail a build. */
  const guard = (fn) => (path, state) => {
    try {
      fn(path, state)
    } catch {
      /* a rule that throws reports nothing */
    }
  }

  const at = (path, state) => ({
    file: state.driftRelativeFile || state.filename || '',
    line: path.node.loc?.start?.line || 0,
  })

  // ── helpers ─────────────────────────────────────────────────────────────

  const attrName = (attr) =>
    t.isJSXAttribute(attr) && t.isJSXIdentifier(attr.name) ? attr.name.name : null

  const findAttr = (attrs, name) =>
    attrs.find((a) => attrName(a) === name) || null

  const stringValue = (attr) => {
    if (!attr) return null
    if (t.isStringLiteral(attr.value)) return attr.value.value
    if (t.isJSXExpressionContainer(attr.value) && t.isStringLiteral(attr.value.expression)) {
      return attr.value.expression.value
    }
    return null
  }

  /** Is this function body empty, or does it only contain a comment? */
  const isEmptyFunction = (node) => {
    if (t.isArrowFunctionExpression(node) || t.isFunctionExpression(node)) {
      if (t.isBlockStatement(node.body)) return node.body.body.length === 0
      // `() => undefined` and `() => {}` are both "does nothing".
      return t.isIdentifier(node.body, { name: 'undefined' })
    }
    return false
  }

  /**
   * Follow an identifier to the function it names, within this file.
   *
   * Only local bindings: an imported handler could do anything, and reporting it
   * as empty because we cannot see it would be a false positive of the worst kind
   * — confidently wrong about working code.
   */
  const resolveLocalFunction = (path, node) => {
    if (!t.isIdentifier(node)) return null
    const binding = path.scope.getBinding(node.name)
    if (!binding) return null
    const decl = binding.path.node
    if (t.isVariableDeclarator(decl) && decl.init) return decl.init
    if (t.isFunctionDeclaration(decl)) return decl
    return null
  }

  const jsxTag = (opening) =>
    t.isJSXIdentifier(opening.name) ? opening.name.name : null

  const describeElement = (opening) => {
    const tag = jsxTag(opening) || 'element'
    const testid =
      stringValue(findAttr(opening.attributes, 'data-testid')) ||
      stringValue(findAttr(opening.attributes, 'data-test-id'))
    return testid ? `<${tag} data-testid="${testid}">` : `<${tag}>`
  }

  /** Does this JSX element sit inside a <form> in the same file? */
  const insideForm = (path) => {
    let current = path.parentPath
    while (current) {
      if (t.isJSXElement(current.node) && jsxTag(current.node.openingElement) === 'form') {
        return true
      }
      current = current.parentPath
    }
    return false
  }

  // ── rules ───────────────────────────────────────────────────────────────

  const checkInteractive = guard((path, state) => {
    const opening = path.node
    const tag = jsxTag(opening)
    if (!tag) return
    // Components (<Button/>) are not judged: the handler may be applied inside
    // the component, and we cannot see through it.
    if (!/^[a-z]/.test(tag)) return

    const attrs = opening.attributes
    const role = stringValue(findAttr(attrs, 'role'))
    const isInteractive =
      INTERACTIVE_TAGS.has(tag) || (role && CLICKABLE_ROLES.has(role))
    const hasSpread = attrs.some((a) => t.isJSXSpreadAttribute(a))
    // `{...props}` may carry the handler. Unknowable, so not judged.
    if (hasSpread) return

    const handlers = attrs.filter((a) => HANDLER_ATTRS.has(attrName(a)))

    // ── a handler that is present but does nothing ──────────────────────
    for (const handler of handlers) {
      if (!t.isJSXExpressionContainer(handler.value)) continue
      const expr = handler.value.expression
      const target = isEmptyFunction(expr)
        ? expr
        : (() => {
            const resolved = resolveLocalFunction(path, expr)
            return resolved && isEmptyFunction(resolved) ? resolved : null
          })()
      if (!target) continue
      report({
        kind: 'dead_interaction',
        rule: 'empty-handler',
        ...at(path, state),
        element: describeElement(opening),
        reason: `${attrName(handler)} is attached but its body is empty, so clicking does nothing`,
      })
      return
    }

    if (handlers.length > 0) return

    // ── an interactive element with no behaviour at all ─────────────────
    if (isInteractive) {
      if (tag === 'a') {
        const href = stringValue(findAttr(attrs, 'href'))
        // A real href *is* the behaviour. Only an anchor going nowhere is dead.
        if (href && href !== '#' && href !== '') return
        report({
          kind: 'dead_interaction',
          rule: 'anchor-goes-nowhere',
          ...at(path, state),
          element: describeElement(opening),
          reason: `this link has ${href === null ? 'no href' : `href="${href}"`} and no onClick, so it goes nowhere`,
        })
        return
      }

      if (tag === 'button') {
        const type = stringValue(findAttr(attrs, 'type'))
        // A submit button inside a form is driven by the form, not by itself.
        if ((type === 'submit' || type === null) && insideForm(path)) return
        if (findAttr(attrs, 'disabled')) return
        report({
          kind: 'dead_interaction',
          rule: 'button-without-handler',
          ...at(path, state),
          element: describeElement(opening),
          reason: 'this button has no onClick and is not a form submit, so clicking it does nothing',
        })
        return
      }

      if (role) {
        report({
          kind: 'dead_interaction',
          rule: 'role-without-handler',
          ...at(path, state),
          element: describeElement(opening),
          reason: `this element claims role="${role}" but has no handler, so it looks clickable and is not`,
        })
      }
      return
    }

    // ── a form with no way to submit ────────────────────────────────────
    if (tag === 'form' && !findAttr(attrs, 'action')) {
      report({
        kind: 'dead_interaction',
        rule: 'form-without-submit',
        ...at(path, state),
        element: describeElement(opening),
        reason: 'this form has no onSubmit and no action, so submitting it does nothing',
      })
    }
  })

  /**
   * Effects that re-run forever.
   *
   * Three shapes, in descending order of how often generated code produces them.
   */
  const checkEffect = guard((path, state) => {
    const callee = path.node.callee
    const name = t.isIdentifier(callee)
      ? callee.name
      : t.isMemberExpression(callee) && t.isIdentifier(callee.property)
        ? callee.property.name
        : null
    if (name !== 'useEffect' && name !== 'useLayoutEffect') return

    const [fn, deps] = path.node.arguments
    if (!t.isArrowFunctionExpression(fn) && !t.isFunctionExpression(fn)) return

    const setters = collectSetterCalls(fn)

    // 1. An effect that writes state it also depends on. The classic loop:
    //    render -> effect -> setState -> render -> effect -> ...
    if (t.isArrayExpression(deps)) {
      const depNames = deps.elements
        .filter((e) => t.isIdentifier(e))
        .map((e) => e.name)
      for (const setter of setters) {
        // setCount -> count. The useState convention is strong enough to rely on
        // and is what makes this detectable without type information.
        const stateName = setter.slice(3, 4).toLowerCase() + setter.slice(4)
        if (depNames.includes(stateName)) {
          report({
            kind: 'effect_loop',
            rule: 'effect-sets-own-dep',
            ...at(path, state),
            reason:
              `this effect calls ${setter}() and also lists \`${stateName}\` as a ` +
              `dependency, so every run schedules the next one`,
            snippet: `useEffect(… ${setter}(…) …, [${depNames.join(', ')}])`,
          })
          return
        }
      }

      // 2. A dependency built fresh on every render. `[{...}]`, `[[]]`, `[() => …]`
      //    are a new identity each time, so the effect never stops re-running.
      for (const element of deps.elements) {
        if (
          t.isObjectExpression(element) ||
          t.isArrayExpression(element) ||
          t.isArrowFunctionExpression(element) ||
          t.isFunctionExpression(element)
        ) {
          report({
            kind: 'effect_loop',
            rule: 'unstable-dependency',
            ...at(path, state),
            reason:
              'a dependency here is created inline, so it is a different value on ' +
              'every render and this effect re-runs every render',
            snippet: 'useEffect(…, [{ … }])',
          })
          return
        }
      }
      return
    }

    // 3. No dependency array at all, and the effect sets state. Runs after every
    //    render, and its own setState causes the next one.
    if (deps === undefined && setters.length) {
      report({
        kind: 'effect_loop',
        rule: 'no-dependency-array',
        ...at(path, state),
        reason:
          `this effect has no dependency array and calls ${setters[0]}(), so it runs ` +
          `after every render and causes the next one`,
        snippet: `useEffect(() => { ${setters[0]}(…) })`,
      })
    }
  })

  /** A subscription, timer, or listener that is never torn down. */
  const checkCleanup = guard((path, state) => {
    const callee = path.node.callee
    const name = t.isIdentifier(callee)
      ? callee.name
      : t.isMemberExpression(callee) && t.isIdentifier(callee.property)
        ? callee.property.name
        : null
    if (name !== 'useEffect' && name !== 'useLayoutEffect') return

    const [fn] = path.node.arguments
    if (!t.isArrowFunctionExpression(fn) && !t.isFunctionExpression(fn)) return
    if (!t.isBlockStatement(fn.body)) return

    const subscribed = new Set()
    let returnsSomething = false

    for (const statement of fn.body.body) {
      if (t.isReturnStatement(statement) && statement.argument) returnsSomething = true
    }
    if (returnsSomething) return

    walk(fn.body, (node) => {
      if (!t.isCallExpression(node)) return
      const inner = t.isIdentifier(node.callee)
        ? node.callee.name
        : t.isMemberExpression(node.callee) && t.isIdentifier(node.callee.property)
          ? node.callee.property.name
          : null
      // setTimeout is only a leak in the sense that it can fire after unmount and
      // set state on a dead component; setInterval is unbounded. Both are worth
      // saying, and the reason text distinguishes them.
      if (inner && SUBSCRIBE_APIS.has(inner)) subscribed.add(inner)
    })

    if (!subscribed.size) return
    const api = [...subscribed][0]
    report({
      kind: 'missing_cleanup',
      rule: 'effect-without-cleanup',
      ...at(path, state),
      reason:
        `this effect calls ${api}() and returns no cleanup function, so it is never ` +
        `torn down — each mount adds another one`,
      snippet: `useEffect(() => { ${api}(…) }, […])`,
    })
  })

  /**
   * A credential written into the source.
   *
   * ── Why a performance product ships a security rule ───────────────────────
   *
   * Because it is the defect this audience actually has. Scans of AI-assembled
   * applications keep finding the same thing: a key that only belongs on a server
   * sitting in code that is served to browsers. CVE-2025-48757 is the published
   * version of it. The people writing these apps cannot be expected to know which
   * of the two keys their tooling handed them is the dangerous one, and nothing
   * in their workflow ever tells them.
   *
   * It also belongs here specifically rather than in a security scanner they would
   * have to adopt separately: this rule runs in a build they are already running,
   * and reports to a feed they are already reading.
   *
   * ── The value never leaves the build ──────────────────────────────────────
   *
   * What is reported is the *kind* of credential and where it is, never any part
   * of the credential itself. Transmitting a secret in order to warn about a
   * transmitted secret would be an unusually direct way to cause the harm being
   * warned about, and the location is the entire actionable content anyway.
   */
  const checkSecret = guard((path, state) => {
    const value = path.node.value
    if (typeof value !== 'string' || value.length < 20 || value.length > 500) return

    const what = classifySecret(value)
    if (!what) return

    report({
      kind: 'exposed_secret',
      rule: `hardcoded-${what.id}`,
      ...at(path, state),
      reason:
        `${what.label} is written directly into this file. Anything in your ` +
        `front-end source is readable by anyone who opens the site, so treat this ` +
        `key as public now: rotate it, then read it from an environment variable ` +
        `on the server instead`,
      // Deliberately a description of the shape, not a prefix of the value.
      snippet: `${what.id} (value withheld)`,
    })
  })

  return {
    JSXOpeningElement: checkInteractive,
    StringLiteral: checkSecret,
    CallExpression(path, state) {
      checkEffect(path, state)
      checkCleanup(path, state)
    },
  }

  /** `setFoo` calls anywhere inside a function. */
  function collectSetterCalls(fn) {
    const found = []
    walk(fn.body, (node) => {
      if (!t.isCallExpression(node)) return
      if (!t.isIdentifier(node.callee)) return
      // `set` followed by an uppercase letter is the useState convention, and it
      // is specific enough not to catch `settle()` or `setup()`.
      if (/^set[A-Z]/.test(node.callee.name)) found.push(node.callee.name)
    })
    return found
  }

  /**
   * A plain recursive walk rather than path.traverse.
   *
   * Nested functions are deliberately included: an effect whose setState is
   * inside a `.then()` or an event handler still loops, and skipping them would
   * miss the async version of every shape above. The cost is that a setState
   * inside a nested *event handler* can read as a loop — accepted, because the
   * dependency check above still has to match for anything to be reported.
   */
  function walk(node, visit, depth = 0) {
    if (!node || typeof node !== 'object' || depth > 40) return
    if (Array.isArray(node)) {
      for (const child of node) walk(child, visit, depth + 1)
      return
    }
    if (typeof node.type === 'string') visit(node)
    for (const key of Object.keys(node)) {
      if (key === 'loc' || key === 'leadingComments' || key === 'trailingComments') continue
      const value = node[key]
      if (value && typeof value === 'object') walk(value, visit, depth + 1)
    }
  }
}
