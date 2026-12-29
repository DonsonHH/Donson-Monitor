import { readFile, lstat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import pg from 'pg'

export const mfaModule = () => import('./native/identity/mfa.mjs')
export function consolePort({ port, adminPort = 9463 }) {
  if (!Number.isInteger(adminPort) || adminPort < 1024 || adminPort > 65535 || adminPort === port)
    throw Error('Invalid console port')
  return adminPort
}
export async function config() {
  const file = process.env.MONITOR_CONFIG
  if (!file || !isAbsolute(file)) throw Error('Missing protected configuration')
  const meta = await lstat(file)
  if (!meta.isFile() || meta.size > 65536 || (process.platform !== 'win32' && meta.mode & 0o077))
    throw Error('Configuration permissions')
  return JSON.parse(await readFile(file, 'utf8'))
}
export function connect(db, { readOnly = false } = {}) {
  if (!db || !db.database || !db.user || !db.host) throw Error('Incomplete database configuration')
  if (
    !/^monitor_[a-z_]+$/.test(db.database) ||
    (!['127.0.0.1', '::1'].includes(db.host) && !db.host.startsWith('/'))
  )
    throw Error('Only a dedicated local cluster is allowed')
  const pool = new pg.Pool({
    user: db.user,
    database: db.database,
    host: db.host,
    password: db.password,
    port: db.port || 5432,
    ssl: false,
    application_name: 'donson-monitor',
    connectionTimeoutMillis: 9000,
    max: 6,
    options: readOnly ? '-c default_transaction_read_only=on' : undefined,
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
  if ((requireClients && !Number(client.total)) || Number(client.missing))
    throw Error('Incomplete client credentials')
  return {
    users: rows.length,
    mfa: rows.filter((r) => r.totp_enabled_at).length,
    clients: Number(client.total),
  }
}
