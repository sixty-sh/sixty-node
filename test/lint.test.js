/**
 * The static rules, tested from both sides.
 *
 * Half of these assert that a rule fires. The other half — the more important
 * half — assert that it does *not*, on code that is correct but superficially
 * resembles the defect. A linter this audience cannot trust is worse than no
 * linter, because a feed with three false findings in it stops being read, and
 * the real finding underneath them goes with it.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { transformAsync } from '@babel/core'
import driftStaticPlugin from '../src/transform/static-plugin.js'

async function lint(code, { filename = '/app/src/Checkout.jsx' } = {}) {
  const findings = []
  await transformAsync(code, {
    filename,
    babelrc: false,
    configFile: false,
    parserOpts: { sourceType: 'module', plugins: ['jsx'] },
    plugins: [[driftStaticPlugin, { root: '/app', onFinding: (f) => findings.push(f) }]],
  })
  return findings
}

const rules = (findings) => findings.map((f) => f.rule).sort()

// ── dead interactions ─────────────────────────────────────────────────────

test('a button with no handler is reported', async () => {
  const found = await lint(`export default () => <button>Save</button>`)
  assert.deepEqual(rules(found), ['button-without-handler'])
  assert.equal(found[0].kind, 'dead_interaction')
  assert.equal(found[0].file, 'src/Checkout.jsx', 'path is repo-relative')
  assert.equal(found[0].line, 1)
})

test('a button with a handler is not reported', async () => {
  const found = await lint(`export default () => <button onClick={save}>Save</button>`)
  assert.deepEqual(found, [])
})

test('a submit button inside a form is driven by the form, not itself', async () => {
  const found = await lint(`
    export default () => (
      <form onSubmit={submit}>
        <button type="submit">Save</button>
      </form>
    )
  `)
  assert.deepEqual(found, [])
})

test('a submit button with no form around it is still dead', async () => {
  const found = await lint(`export default () => <button type="button">Save</button>`)
  assert.deepEqual(rules(found), ['button-without-handler'])
})

test('an empty handler is reported even though it is attached', async () => {
  const found = await lint(`export default () => <button onClick={() => {}}>Save</button>`)
  assert.deepEqual(rules(found), ['empty-handler'])
})

test('an empty handler declared elsewhere in the file is followed and reported', async () => {
  const found = await lint(`
    export default function Page() {
      const handleSave = () => {}
      return <button onClick={handleSave}>Save</button>
    }
  `)
  assert.deepEqual(rules(found), ['empty-handler'])
})

test('a handler imported from elsewhere is never judged', async () => {
  // We cannot see the body, and being confidently wrong about working code is
  // the failure mode that discredits the whole feed.
  const found = await lint(`
    import { handleSave } from './actions'
    export default () => <button onClick={handleSave}>Save</button>
  `)
  assert.deepEqual(found, [])
})

test('a spread may carry the handler, so the element is not judged', async () => {
  const found = await lint(`export default (props) => <button {...props}>Save</button>`)
  assert.deepEqual(found, [])
})

test('a custom component is not judged — the handler may be inside it', async () => {
  const found = await lint(`export default () => <Button>Save</Button>`)
  assert.deepEqual(found, [])
})

test('an anchor going nowhere is reported, a real link is not', async () => {
  assert.deepEqual(rules(await lint(`export default () => <a href="#">Next</a>`)), [
    'anchor-goes-nowhere',
  ])
  assert.deepEqual(await lint(`export default () => <a href="/orders">Orders</a>`), [])
  assert.deepEqual(await lint(`export default () => <a href="#" onClick={go}>Next</a>`), [])
})

test('a form with no submit path is reported', async () => {
  assert.deepEqual(rules(await lint(`export default () => <form><input /></form>`)), [
    'form-without-submit',
  ])
  assert.deepEqual(await lint(`export default () => <form action="/x"><input /></form>`), [])
  assert.deepEqual(await lint(`export default () => <form onSubmit={s}><input /></form>`), [])
})

test('an element claiming a clickable role with no handler is reported', async () => {
  const found = await lint(`export default () => <div role="button">Delete</div>`)
  assert.deepEqual(rules(found), ['role-without-handler'])
})

test('a plain div is not an interaction and is never reported', async () => {
  assert.deepEqual(await lint(`export default () => <div>hello</div>`), [])
})

test('a disabled button is correct behaviour, not a dead one', async () => {
  assert.deepEqual(await lint(`export default () => <button disabled>Save</button>`), [])
})

// ── effect loops ──────────────────────────────────────────────────────────

test('an effect that sets state it depends on is reported', async () => {
  const found = await lint(`
    export default function C() {
      const [count, setCount] = useState(0)
      useEffect(() => { setCount(count + 1) }, [count])
    }
  `)
  assert.deepEqual(rules(found), ['effect-sets-own-dep'])
  assert.equal(found[0].kind, 'effect_loop')
  assert.match(found[0].reason, /setCount/)
  assert.match(found[0].reason, /count/)
})

test('an effect that sets state it does not depend on is fine', async () => {
  const found = await lint(`
    export default function C() {
      const [count, setCount] = useState(0)
      useEffect(() => { setCount(0) }, [userId])
    }
  `)
  assert.deepEqual(found, [])
})

test('an inline object dependency is a new value every render', async () => {
  const found = await lint(`
    export default function C() {
      useEffect(() => { load() }, [{ id: 1 }])
    }
  `)
  assert.deepEqual(rules(found), ['unstable-dependency'])
})

test('an effect with no dep array that sets state is reported', async () => {
  const found = await lint(`
    export default function C() {
      useEffect(() => { setReady(true) })
    }
  `)
  assert.deepEqual(rules(found), ['no-dependency-array'])
})

test('an effect with no dep array that sets no state is not a loop', async () => {
  const found = await lint(`
    export default function C() {
      useEffect(() => { console.log('render') })
    }
  `)
  assert.deepEqual(found, [])
})

test('an empty dep array is the correct run-once form', async () => {
  const found = await lint(`
    export default function C() {
      useEffect(() => { setReady(true) }, [])
    }
  `)
  assert.deepEqual(found, [])
})

test('a setter called inside a promise chain still counts', async () => {
  const found = await lint(`
    export default function C() {
      useEffect(() => { fetchIt().then(() => setPage(page)) }, [page])
    }
  `)
  assert.deepEqual(rules(found), ['effect-sets-own-dep'])
})

test('settle() and setup() are not state setters', async () => {
  const found = await lint(`
    export default function C() {
      useEffect(() => { settle(); setup() }, [settle])
    }
  `)
  assert.deepEqual(found, [])
})

// ── missing cleanup ───────────────────────────────────────────────────────

test('an interval with no cleanup is reported', async () => {
  const found = await lint(`
    export default function C() {
      useEffect(() => { setInterval(tick, 1000) }, [])
    }
  `)
  assert.deepEqual(rules(found), ['effect-without-cleanup'])
  assert.equal(found[0].kind, 'missing_cleanup')
})

test('an interval that is cleaned up is fine', async () => {
  const found = await lint(`
    export default function C() {
      useEffect(() => {
        const id = setInterval(tick, 1000)
        return () => clearInterval(id)
      }, [])
    }
  `)
  assert.deepEqual(found, [])
})

test('a listener with no cleanup is reported', async () => {
  const found = await lint(`
    export default function C() {
      useEffect(() => { window.addEventListener('resize', onResize) }, [])
    }
  `)
  assert.deepEqual(rules(found), ['effect-without-cleanup'])
})

// ── never break a build ───────────────────────────────────────────────────

test('excluded paths are not linted', async () => {
  const found = await lint(`export default () => <button>Save</button>`, {
    filename: '/app/src/Checkout.test.jsx',
  })
  assert.deepEqual(found, [])
})

test('a file with no JSX and no hooks produces nothing rather than throwing', async () => {
  assert.deepEqual(await lint(`export const a = 1 + 1`), [])
})
