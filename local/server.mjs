import { locks } from './native/locks.mjs'
import { config, connect, identityCheck, consolePort } from './config.mjs'
import { readWebsitePolicy } from './probe-policy.mjs'
import { serve } from './native/serve.mjs'
import { isAbsolute } from 'node:path'

// The web process maintains live session and probe state in memory. Its database
// connection holds a session-level lease so two installations cannot silently
// become simultaneous writers. Losing that connection stops intake immediately.
async function claimWriter(pool, onLoss) {
  const db = await pool.connect()
  let held = false
  try {
    db.once('error', onLoss)
    const {
      rows: [result],
    } = await db.query(`select pg_try_advisory_lock(${locks.writer}) as ok`)
    if (!result.ok) throw Error('Monitor database is already in use')
    held = true
    return () => {
      db.off('error', onLoss)
      db.release(true)
    }
  } finally {
    if (!held) {
      db.off('error', onLoss)
      db.release(true)
    }
  }
}
export async function start(c) {
  if (
    c.target.user !== 'cf_monitor_worker' ||
    !isAbsolute(c.dir) ||
    c.source ||
    c.archiveKey ||
    c.runtimePassword
  )
    throw Error('Use a runtime-only configuration')
  const candidate = c.mode === 'candidate'
  const address = new URL(c.origin)
  if (
    address.origin !== c.origin ||
    (address.protocol !== 'https:' && !(candidate && c.origin === 'http://127.0.0.1:' + c.port))
  )
    throw Error('HTTPS origin required')
  if (!Number.isInteger(c.port) || c.port < 1024 || c.port > 65535) throw Error('Invalid listening port')
  if (c.mode !== undefined && !candidate && c.mode !== 'live') throw Error('Unknown mode')
  if (candidate && (c.schedule !== false || !c.snapshot)) throw Error('Invalid candidate configuration')
  const pool = connect(c.target, { readOnly: candidate })
  let app,
    release,
    closing,
    lost = false
  function leaseLost() {
    lost = true
    console.error('Writer lease lost')
    if (app)
      void close().catch(() => {
        process.exitCode = 1
      })
  }
  function close() {
    return (closing ??= (async () => {
      try {
        await app?.close()
      } finally {
        release?.()
        await pool.end()
      }
    })())
  }
  try {
    const {
      rows: [state],
    } = await pool.query(`select active, verified, current_setting('transaction_read_only') as readonly,
        to_char(last_snapshot at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as snapshot
        from monitor_local.state where singleton`)
    if (!state?.verified || state.active === candidate) throw Error('Database state does not match mode')
    if (candidate && (state.snapshot !== c.snapshot || state.readonly !== 'on'))
      throw Error('Snapshot mismatch')
    if (!candidate) {
      if (state.readonly !== 'off') throw Error('Live database must be writable')
      const probe = await pool.connect()
      try {
        // Exercise actual writer privileges without changing any record or advancing a sequence.
        await probe.query('begin')
        await probe.query('update public.clients set name=name where false')
        await probe.query('insert into public.records (client,time) select null::text,now() where false')
        await probe.query('delete from public.website_checks where false')
        const {
          rows: [access],
        } = await probe.query(
          "select has_sequence_privilege(current_user, 'public.records_id_seq', 'USAGE') as can_insert",
        )
        if (!access.can_insert) throw Error('Missing sequence access')
      } finally {
        try {
          await probe.query('rollback')
        } finally {
          probe.release()
        }
      }
    }
    await identityCheck(pool, c.jwt, { requireClients: false })
    if (!candidate) release = await claimWriter(pool, leaseLost)
    app = await serve({
      pool,
      dir: c.dir,
      origin: c.origin,
      jwt: c.jwt,
      port: c.port,
      adminPort: candidate ? undefined : consolePort(c),
      schedule: c.schedule === true,
      websitePolicy: candidate ? [] : await readWebsitePolicy(process.env.MONITOR_WEBSITE_POLICY),
      snapshot: candidate ? state.snapshot : undefined,
    })
    if (lost) throw Error('Lost writer lease during startup')
    return { done: app.done, close }
  } catch (e) {
    await close()
    throw e
  }
}
if (import.meta.main) {
  try {
    const app = await start(await config())
    let stopping = false
    const stop = () => {
      stopping = true
      void app.close()
    }
    process.once('SIGINT', stop)
    process.once('SIGTERM', stop)
    await app.done
    if (!stopping) {
      await app.close()
      process.exitCode = 1
    }
  } catch (e) {
    console.error('Startup failed', e.code || e.name)
    process.exitCode = 1
  }
}
