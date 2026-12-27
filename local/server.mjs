import { config, connect, identityCheck } from './config.mjs'
import { readWebsitePolicy } from './probe-policy.mjs'
import { serve } from './runtime.mjs'
import { isAbsolute } from 'node:path'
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
  if (c.mode !== undefined && !candidate && c.mode !== 'live') throw Error('Unknown mode')
  if (candidate && (c.schedule !== false || !c.snapshot)) throw Error('Invalid candidate configuration')
  const pool = connect(c.target, { readOnly: candidate })
  let app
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
    await identityCheck(pool, c.jwt, { requireClients: candidate })
    app = await serve({
      pool,
      dir: c.dir,
      origin: c.origin,
      jwt: c.jwt,
      port: c.port,
      schedule: c.schedule === true,
      websitePolicy: candidate ? [] : await readWebsitePolicy(process.env.MONITOR_WEBSITE_POLICY),
      snapshot: candidate ? state.snapshot : undefined,
    })
    return {
      done: app.done,
      async close() {
        await app.close()
        await pool.end()
      },
    }
  } catch (e) {
    await pool.end()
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
