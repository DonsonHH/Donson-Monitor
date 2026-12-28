import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  decryptTotpSecret,
  encryptTotpSecret,
  generateRecoveryCodes,
  hashRecoveryCode,
  totpCode,
  validStep,
} from '../native/identity/mfa.mjs'
import { hashPassword, verifyPassword } from '../native/identity/password.mjs'

// Synthetic records produced by the previous release, plus the public RFC 6238 example.
const fixture = { JWT_SECRET: 'public-fixture-'.repeat(3) }
const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'
const encrypted = 'v1.N0fM-bKXwCNjEkQr.TzVouYYTJGMUlOacM0Omy8U5DO_i3Y8XuWva581SOtwpUvuz1twH2TZufMdc_uoh'

test('restored TOTP secrets and recovery codes retain their identity, integrity and representation', async () => {
  assert.equal(await decryptTotpSecret(encrypted, 'example-user', fixture), secret)
  await assert.rejects(decryptTotpSecret(encrypted, 'other-user', fixture))
  await assert.rejects(decryptTotpSecret(encrypted + '.', 'example-user', fixture))
  await assert.rejects(decryptTotpSecret(encrypted, 'example-user', { JWT_SECRET: 'different'.repeat(6) }))
  const renewed = await encryptTotpSecret(secret, 'example-user', fixture)
  assert.notEqual(renewed, encrypted)
  assert.equal(await decryptTotpSecret(renewed, 'example-user', fixture), secret)
  assert.equal(
    await hashRecoveryCode(' ABCD-EFGH-ijkl-MNOP-QRST-UVWX ', fixture),
    'uGI6Lq0S_RPcnMEtZKLDRqPVqZZms-H1FHvoWqdaieg',
  )
  const backup = await generateRecoveryCodes(fixture)
  assert.equal(new Set(backup.codes).size, 8)
  assert.equal(new Set(backup.hashes).size, 8)
  assert.match(backup.codes[0], /^[A-Z2-7]{4}(-[A-Z2-7]{4}){5}$/)
})

test('authenticator codes honor the 30 second clock, a single step of skew and the last accepted step', () => {
  for (const [second, expected] of [
    [59, '287082'],
    [1111111109, '081804'],
    [1234567890, '005924'],
    [20000000000, '353130'],
  ]) {
    const step = Math.floor(second / 30)
    assert.equal(totpCode(secret, step), expected)
    assert.equal(validStep(secret, expected, -1, second * 1000), step)
    assert.equal(validStep(secret, expected, step, second * 1000), null)
    assert.equal(validStep(secret, expected, -1, second * 1000 + 60_000), null)
    assert.equal(validStep(secret, expected, -1, second * 1000 + 30_000), step)
  }
})

test('new password records use independent salts and are verifiable without a Worker runtime', async () => {
  const password = 'synthetic passphrase for testing'
  const first = await hashPassword(password)
  assert.match(first, /^pbkdf2_sha256\$600000\$/)
  assert.notEqual(first, await hashPassword(password))
  assert.equal(await verifyPassword(password, first), true)
  assert.equal(await verifyPassword('wrong password', first), false)
  assert.equal(await verifyPassword(password, first.replace('600000', '999999999')), false)
})
