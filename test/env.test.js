/**
 * Both spellings of every setting.
 *
 * The old names are set in deployments nobody is going to revisit. If this file
 * ever fails, the symptom in the field is an agent that starts cleanly, finds no
 * key, and reports nothing — which is indistinguishable from an app with no
 * traffic, and is the exact failure this product exists to eliminate.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { env, envNumber, envName } from '../src/env.js'

const withEnv = (vars, fn) => {
  const saved = { ...process.env }
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('SIXTY_') || key.startsWith('DRIFT_')) delete process.env[key]
  }
  Object.assign(process.env, vars)
  try {
    return fn()
  } finally {
    for (const key of Object.keys(process.env)) delete process.env[key]
    Object.assign(process.env, saved)
  }
}

test('the current name is read', () => {
  withEnv({ SIXTY_API_KEY: 'new' }, () => assert.equal(env('API_KEY'), 'new'))
})

test('the old name still answers', () => {
  withEnv({ DRIFT_API_KEY: 'old' }, () => assert.equal(env('API_KEY'), 'old'))
})

test('the current name wins when both are set', () => {
  // A deployment mid-migration has both. Preferring the old one would make the
  // new variable look broken to whoever just added it.
  withEnv({ SIXTY_API_KEY: 'new', DRIFT_API_KEY: 'old' }, () =>
    assert.equal(env('API_KEY'), 'new')
  )
})

test('an empty value is treated as absent, under either name', () => {
  // `SIXTY_API_KEY=` in a compose file is someone forgetting to fill it in, not a
  // key that happens to be the empty string.
  withEnv({ SIXTY_API_KEY: '', DRIFT_API_KEY: 'old' }, () =>
    assert.equal(env('API_KEY'), 'old')
  )
  withEnv({ SIXTY_API_KEY: '' }, () => assert.equal(env('API_KEY', 'fallback'), 'fallback'))
})

test('a missing variable returns the fallback', () => {
  withEnv({}, () => assert.equal(env('API_KEY', 'fallback'), 'fallback'))
  withEnv({}, () => assert.equal(env('API_KEY'), undefined))
})

test('numbers are parsed, and nonsense falls back rather than becoming NaN', () => {
  // Number('') is 0 and Number('abc') is NaN; both would silently reconfigure a
  // bucket size or a flush interval to something nobody chose.
  withEnv({ SIXTY_FLUSH_MS: '2000' }, () => assert.equal(envNumber('FLUSH_MS', 15000), 2000))
  withEnv({ DRIFT_FLUSH_MS: '2000' }, () => assert.equal(envNumber('FLUSH_MS', 15000), 2000))
  withEnv({ SIXTY_FLUSH_MS: 'soon' }, () => assert.equal(envNumber('FLUSH_MS', 15000), 15000))
  withEnv({}, () => assert.equal(envNumber('FLUSH_MS', 15000), 15000))
})

test('which name was used is reportable', () => {
  withEnv({ DRIFT_SERVICE: 'x' }, () => assert.equal(envName('SERVICE'), 'DRIFT_SERVICE'))
  withEnv({ SIXTY_SERVICE: 'x' }, () => assert.equal(envName('SERVICE'), 'SIXTY_SERVICE'))
  withEnv({}, () => assert.equal(envName('SERVICE'), null))
})
