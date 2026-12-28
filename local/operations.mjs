import { config, connect, identityCheck } from './config.mjs'
import { capture, restore, inventory, verifyStage } from './archive.mjs'
import { initialize } from './db.mjs'
import { isAbsolute } from 'node:path'
export async function operate(c, action, file) {
  const pool = connect(c.target, { readOnly: ['inventory', 'backup'].includes(action) })
  try {
    if (action === 'inventory') return await inventory(pool)
    if (action === 'init') {
      if (!/^[a-f0-9]{64}$/.test(c.runtimePassword) || c.dedicated !== true)
        throw Error('Confirm dedicated cluster and set runtime password')
      await initialize(pool, c.runtimePassword)
      return { initialized: true }
    }
    if (['backup', 'restore'].includes(action)) {
      if (!isAbsolute(file) || !file.endsWith('.signal') || !/^[a-f0-9]{64}$/.test(c.archiveKey))
        throw Error('Private archive path or key missing')
      const key = Buffer.from(c.archiveKey, 'hex')
      try {
        if (action === 'restore')
          return await restore(pool, file, key).then((r) => ({
            changed: r.changed,
            tables: Object.keys(r.totals).length,
            rows: Object.fromEntries(Object.entries(r.totals).map(([k, v]) => [k, v.rows])),
          }))
        const totals = await capture(pool, file, key)
        return {
          tables: Object.keys(totals).length,
          rows: Object.fromEntries(Object.entries(totals).map(([t, d]) => [t, d.rows])),
        }
      } finally {
        key.fill(0)
      }
    }
    if (action === 'verify' || action === 'activate') {
      const client = await pool.connect()
      try {
        const verified = await verifyStage(client)
        const counts = await identityCheck(client, c.jwt, { requireClients: false })
        if (action === 'activate') {
          if (c.approvedSnapshot !== verified.snapshot || c.approvedReceipt !== verified.receipt)
            throw Error('Snapshot not approved')
          await client.query('update monitor_local.state set active=true where singleton')
        }
        await client.query('commit')
        return {
          ...counts,
          ...verified,
          active: action === 'activate',
        }
      } catch (e) {
        await client.query('rollback')
        throw e
      } finally {
        client.release()
      }
    }
    throw Error('Unknown action')
  } finally {
    await pool.end()
  }
}
if (import.meta.main) {
  try {
    console.log(JSON.stringify(await operate(await config(), process.argv[2], process.argv[3])))
  } catch (e) {
    console.error('Operation stopped', e.code || e.name)
    process.exitCode = 1
  }
}
