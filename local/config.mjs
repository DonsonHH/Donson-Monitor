import { readFile, stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import pg from 'pg'
import { existsSync } from 'node:fs'

// The signed-in user's MFA must be checked using the same implementation as the Worker.
export const mfaModule = () =>
  existsSync(new URL('./built/mfa.mjs', import.meta.url))
    ? import('./built/mfa.mjs')
    : import('../worker/src/auth/mfa.ts')
export async function config() {
  const file = process.env.MONITOR_CONFIG
  if (!file || !isAbsolute(file)) throw Error('Missing protected configuration')
  const meta = await stat(file)
  if (!meta.isFile() || (process.platform !== 'win32' && meta.mode & 0o077))
    throw Error('Configuration permissions')
  return JSON.parse(await readFile(file, 'utf8'))
}
export function connect(db, { remote = false, readOnly = false } = {}) {
  if (!db || !db.database || !db.user || !db.host) throw Error('Incomplete database configuration')
  if (
    !remote &&
    (!/^monitor_[a-z_]+$/.test(db.database) ||
      (!['127.0.0.1', '::1'].includes(db.host) && !db.host.startsWith('/')))
  )
    throw Error('Only a dedicated local cluster is allowed')
  if (remote && !db.host.endsWith('.supabase.co') && !db.host.endsWith('.supabase.com'))
    throw Error('Unexpected source')
  const pool = new pg.Pool({
    user: db.user,
    database: db.database,
    host: db.host,
    password: db.password,
    port: db.port || 5432,
    ssl: remote ? { rejectUnauthorized: true, ...(db.ca ? { ca: db.ca } : {}) } : false,
    application_name: 'donson-monitor',
    connectionTimeoutMillis: 9000,
    max: remote ? 1 : 5,
    options: remote || readOnly ? '-c default_transaction_read_only=on' : undefined,
  })
  pool.on('error', () => console.error('Idle database connection closed'))
  return pool
}
export async function identityCheck(db, jwt, { requireClients = true } = {}) {
  if (!jwt || Buffer.byteLength(jwt.trim()) < 32) throw Error('Missing signing secret')
  const { rows } = await db.query('select uuid,totp_secret_enc,totp_enabled_at from public.users')
  if (!rows.length) throw Error('Missing owners')
  const { decryptTotpSecret } = await mfaModule()
  for (const r of rows) {
    if (r.totp_enabled_at && !r.totp_secret_enc) throw Error('Incomplete MFA state')
    if (r.totp_secret_enc && !(await decryptTotpSecret(r.totp_secret_enc, r.uuid, { JWT_SECRET: jwt })))
      throw Error('MFA key mismatch')
  }
  const {
    rows: [client],
  } = await db.query(
    "select count(*) as total,count(*) filter(where nullif(token,'') is null and nullif(token_hash,'') is null) as missing from clients",
  )
  if ((requireClients && !Number(client.total)) || Number(client.missing)) throw Error('Incomplete client credentials')
  return {
    users: rows.length,
    mfa: rows.filter((r) => r.totp_enabled_at).length,
    clients: Number(client.total),
  }
}
