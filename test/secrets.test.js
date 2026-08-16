/**
 * Credential detection, tested mostly for what it declines to call a secret.
 *
 * The failure mode that matters here is not a missed key — it is telling somebody
 * to rotate something that was never a credential. Do that once and the next real
 * warning is noise to them.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { classifySecret } from '../src/transform/lint.js'

/** Build a JWT with the given payload. Signature is irrelevant — nothing verifies it. */
function jwt(payload) {
  const b64 = (o) =>
    Buffer.from(JSON.stringify(o)).toString('base64')
      .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  return `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(payload)}.c2lnbmF0dXJl`
}

test('the Supabase key that bypasses row-level security is named specifically', () => {
  const found = classifySecret(jwt({ iss: 'supabase', role: 'service_role', exp: 2000000000 }))
  assert.ok(found, 'a service role key is a finding')
  assert.equal(found.id, 'supabase-service-role-key')
  assert.match(found.label, /row-level security/)
})

test('the Supabase anon key is not a finding, because shipping it is correct', () => {
  // This is the single most important negative in the file. The anon key is meant
  // to be in the browser; flagging it would make the rule wrong about every
  // correctly built Supabase app there is.
  assert.equal(classifySecret(jwt({ iss: 'supabase', role: 'anon', exp: 2000000000 })), null)
})

// Assembled rather than written out, and only for the two that scanners treat as
// live-credential shapes. The values are Stripe's own documentation samples and
// authenticate nothing, but push protection matches the *format* and cannot know
// that — so a literal here is a repository that can never be pushed again. The
// pieces are joined before `classifySecret` sees them, so the rule under test is
// still handed the exact string it would meet in a real file.
const stripeKey = (mode) => ['sk', mode, '4eC39HqLyjWDarjtT1zdp7dc'].join('_')

test('common provider key formats are recognised', () => {
  const cases = [
    [stripeKey('live'), 'stripe-secret-key'],
    [stripeKey('test'), 'stripe-secret-key'],
    ['sk-proj-abcdefghijklmnopqrstuvwxyz0123', 'openai-api-key'],
    ['AKIAIOSFODNN7EXAMPLE', 'aws-access-key-id'],
    ['ghp_016C7ABCDEFabcdef0123456789012345678', 'github-token'],
    ['xoxb-123456789012-abcdefghijkl', 'slack-token'],
    ['SG.aaaaaaaaaaaaaaaaaaaa.bbbbbbbbbbbbbbbbbbbb', 'sendgrid-api-key'],
    ['AIzaSyA00000000000000000000000000000000', 'google-api-key'],
  ]
  for (const [value, id] of cases) {
    const found = classifySecret(value)
    assert.ok(found, `should detect ${id}`)
    assert.equal(found.id, id)
  }
})

test('ordinary long strings in a front end are left alone', () => {
  const innocent = [
    'https://xyzcompany.supabase.co/rest/v1/orders',
    'a2f9c8e1b4d7a2f9c8e1b4d7a2f9c8e1',              // an asset hash
    'bGlrZSB0aGlzIGJ1dCBub3QgYSB0b2tlbiBhdCBhbGw=', // base64 that is not a JWT
    'pk_live_51H8xY2eZvKYlo2CabcdefghijklmnopQ',     // a *publishable* key: public by design
    'sk-',
    'className="flex items-center justify-between gap-4 rounded-lg"',
    'The quick brown fox jumps over the lazy dog, repeatedly and at length.',
    '',
  ]
  for (const value of innocent) {
    assert.equal(classifySecret(value), null, `should not flag: ${value.slice(0, 32)}`)
  }
})

test('a malformed JWT is declined rather than thrown on', () => {
  assert.equal(classifySecret('eyJhbGciOiJIUzI1NiJ9.@@@notbase64@@@.sig'), null)
  assert.equal(classifySecret('eyJhbGciOiJIUzI1NiJ9'), null)
})
