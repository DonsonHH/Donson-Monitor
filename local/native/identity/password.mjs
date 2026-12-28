import { createHash, pbkdf2, randomBytes, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'

const derive = promisify(pbkdf2)
const iterations = 600_000
const dummySalt = randomBytes(16)

// Compatible with the archived reader during an application-only rollback.
export async function hashPassword(password) {
  const salt = randomBytes(16)
  const hash = await derive(password, salt, iterations, 32, 'sha256')
  return ['pbkdf2_sha256', iterations, salt.toString('base64'), hash.toString('base64')].join('$')
}

export async function verifyPassword(password, stored = '') {
  const parts = stored.split('$')
  const count = Number(parts[1])
  const salt = Buffer.from(parts[2] || '', 'base64')
  const hash = Buffer.from(parts[3] || '', 'base64')
  const usable =
    parts.length === 4 &&
    parts[0] === 'pbkdf2_sha256' &&
    Number.isSafeInteger(count) &&
    count >= 10_000 &&
    count <= 2_000_000 &&
    hash.length === 32 &&
    salt.length >= 16 &&
    salt.length <= 128 &&
    salt.toString('base64') === parts[2] &&
    hash.toString('base64') === parts[3]
  // Give older credentials, absent users and invalid hashes the same minimum cost.
  if (usable) {
    const result = await derive(password, salt, count, 32, 'sha256')
    if (count < iterations) await derive(password, dummySalt, iterations - count, 32, 'sha256')
    return timingSafeEqual(result, hash)
  }
  await derive(password, dummySalt, iterations, 32, 'sha256')
  if (!/^[a-f0-9]{64}$/i.test(stored)) return false
  const legacy = createHash('sha256')
    .update(password + 'cf-monitor-salt')
    .digest()
  return timingSafeEqual(legacy, Buffer.from(stored, 'hex'))
}
