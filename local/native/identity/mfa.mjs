import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto'

// These labels and the v1 AES-GCM envelope are part of the backup format.
function key(env, purpose) {
  const material = env.JWT_SECRET?.trim()
  if (!material || Buffer.byteLength(material) < 32) throw Error('Missing credentials key')
  return hkdfSync('sha256', material, 'cf-vps-monitor/mfa-key/v1', purpose, 32)
}

export async function encryptTotpSecret(secret, uuid, env) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key(env, 'totp-secret-encryption'), iv)
  cipher.setAAD(Buffer.from(uuid))
  const data = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final(), cipher.getAuthTag()])
  return `v1.${iv.toString('base64url')}.${data.toString('base64url')}`
}

export async function decryptTotpSecret(encrypted, uuid, env) {
  if (!/^v1\.[\w-]{16}\.[\w-]{23,400}$/.test(encrypted)) throw Error('Invalid authenticator data')
  const [, iv, text] = encrypted.split('.')
  const bytes = Buffer.from(text, 'base64url')
  if (bytes.toString('base64url') !== text) throw Error('Invalid authenticator data')
  const decipher = createDecipheriv(
    'aes-256-gcm',
    key(env, 'totp-secret-encryption'),
    Buffer.from(iv, 'base64url'),
  )
  decipher.setAAD(Buffer.from(uuid))
  decipher.setAuthTag(bytes.subarray(-16))
  const secret = Buffer.concat([decipher.update(bytes.subarray(0, -16)), decipher.final()]).toString('utf8')
  if (!/^[A-Z2-7]{16,256}$/.test(secret)) throw Error('Invalid authenticator secret')
  return secret
}

const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
// The authenticator and recovery formats use complete 5-byte groups, without padding.
function randomBase32(size) {
  let value = 0,
    bits = 0,
    output = ''
  for (const byte of randomBytes(size)) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) {
      bits -= 5
      output += alphabet[(value >>> bits) & 31]
    }
  }
  return output
}
function decode32(text) {
  const bytes = []
  let value = 0,
    bits = 0
  for (const char of text) {
    const index = alphabet.indexOf(char)
    if (index === -1) throw Error('Invalid authenticator secret')
    value = (value << 5) | index
    bits += 5
    if (bits >= 8) {
      bits -= 8
      bytes.push((value >>> bits) & 255)
    }
  }
  return Buffer.from(bytes)
}

export function newAuthenticator(username) {
  const secret = randomBase32(20),
    issuer = 'Donson Monitor'
  const label = encodeURIComponent(`${issuer}:${username}`)
  const params = new URLSearchParams({ secret, issuer, algorithm: 'SHA1', digits: '6', period: '30' })
  return { secret, uri: `otpauth://totp/${label}?${params}` }
}

export function totpCode(secret, step) {
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(step))
  const mac = createHmac('sha1', decode32(secret)).update(counter).digest()
  const truncated = mac.readUInt32BE(mac.at(-1) & 15) & 0x7fffffff
  return String(truncated % 1_000_000).padStart(6, '0')
}

export function validStep(secret, code, last, time = Date.now()) {
  if (!/^\d{6}$/.test(code)) return null
  const current = Math.floor(time / 30_000)
  for (const step of [current, current - 1, current + 1]) {
    if (step >= 0 && step > last && timingSafeEqual(Buffer.from(code), Buffer.from(totpCode(secret, step))))
      return step
  }
  return null
}

export async function hashRecoveryCode(code, env) {
  const normalized = code.toUpperCase().replace(/[\s-]/g, '')
  if (!/^[A-Z2-7]{24}$/.test(normalized)) return null
  return createHmac('sha256', key(env, 'totp-recovery-code-hmac')).update(normalized).digest('base64url')
}

export async function generateRecoveryCodes(env) {
  const codes = Array.from({ length: 8 }, () => randomBase32(15).match(/.{4}/g).join('-'))
  return { codes, hashes: await Promise.all(codes.map((code) => hashRecoveryCode(code, env))) }
}
