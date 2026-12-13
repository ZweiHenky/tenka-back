import assert from 'node:assert/strict'
import { test } from 'node:test'
import { resolveDevelopmentScriptOptions } from './development-script-policy.mjs'

const name = 'reset-development-ad-free-attempt'
const email = '--email=test@example.com'
const attempt = '--attempt-id=00000000-0000-0000-0000-000000000001'
const confirm = '--confirm=reset-development-ad-free-attempt'

test('allows scoped inspection without authorizing a reset', () => {
  assert.deepEqual(resolveDevelopmentScriptOptions(name, [email]), { dryRun: false, childArgs: [email] })
})

test('requires an exact attempt and confirmation together for reset', () => {
  for (const args of [[email, attempt], [email, confirm], [attempt, confirm], [email, attempt, confirm, '--all'], [email, email]]) {
    assert.throws(() => resolveDevelopmentScriptOptions(name, args))
  }
  assert.deepEqual(resolveDevelopmentScriptOptions(name, [email, attempt, confirm]).childArgs, [email, attempt, confirm])
})

test('rechecking evidence requires an explicit account and confirmation', () => {
  const account = '--billing-account-id=billing_12345678'
  const confirmRecheck = '--confirm=recheck-development-ad-free'
  for (const args of [[], [account], [confirmRecheck], [account, confirmRecheck, '--all'], ['--billing-account-id=invalid', confirmRecheck]]) {
    assert.throws(() => resolveDevelopmentScriptOptions('recheck-development-ad-free', args))
  }
  assert.deepEqual(resolveDevelopmentScriptOptions('recheck-development-ad-free', [account, confirmRecheck]).childArgs, [account, confirmRecheck])
})
