import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { scratch, freePort } from '../scratch.mjs'
import { initialize } from '../db.mjs'
import { serve } from '../runtime.mjs'

test('a failed maintenance step is reported to the local timer without stopping subsequent jobs', async (t) => {
  const cluster = await scratch()
  const pool = await cluster.create('monitor_schedule')
  let service
  t.after(async () => {
    await service?.close()
    await cluster.close()
  })
  await initialize(pool)
  const {
    rows: [counts],
  } = await pool.query(
    'select (select count(*) from website_monitors)::int as websites, (select count(*) from clients)::int as probes',
  )
  assert.equal(counts.websites + counts.probes, 0)
  service = await serve({
    pool,
    dir: join(cluster.dir, 'run'),
    origin: 'https://monitor.example.org',
    port: await freePort(),
    jwt: randomBytes(32).toString('hex'),
    schedule: true,
  })
  assert.equal(await service.runMaintenance(), true)
  await pool.query(
    'alter function public.cfm_due_website_monitors(text,integer) rename to paused_test_site_query',
  )
  assert.equal(await service.runMaintenance(), false)
  await pool.query(
    'alter function public.paused_test_site_query(text,integer) rename to cfm_due_website_monitors',
  )
  assert.equal(await service.runMaintenance(), true)
})

test('a fresh remote recovery is reconciled once even when no local website check is due', async (t) => {
  const d = await scratch(),
    pool = await d.create('monitor_reconcile')
  let service
  t.after(async () => {
    await service?.close()
    await d.close()
  })
  await initialize(pool)
  const { createHash } = await import('node:crypto')
  const { rpcFor } = await import('../db.mjs')
  const scope = [1, 2, 3].map((id) => ({
    id,
    sha256: createHash('sha256').update(`https://check-${id}.example.org`).digest('hex'),
  }))
  await pool.query(`insert into website_monitors(name,url,agent_probe_mode,agent_probe_status_enabled,interval_sec,grace_period_sec,status,last_notified_at,last_checked_at)
  values ('Recovery','https://check-1.example.org','country_auto',true,120,90,'down',now()-interval '3 minutes',now())`)
  await pool.query("update settings set value='none' where key='notification_method'")
  const rpc = await rpcFor(pool, scope)
  await rpc('cfm_record_website_check', {
    input_check: {
      monitor_id: 1,
      config_revision:(await rpc('cfm_website_monitor',{input_id:1})).config_revision,
      ok: true,
      source_type: 'agent',
      checked_at: new Date().toISOString(),
      latency_ms: 32,
      status_code: 200,
    },
  })
  assert.ok((await rpc('cfm_website_monitor', { input_id: 1 })).last_notified_at)
  assert.deepEqual(
    await rpc('cfm_due_website_monitors', { input_now: new Date().toISOString(), input_limit: 50 }),
    [],
  )
  service = await serve({
    pool,
    websitePolicy: scope,
    dir: join(d.dir, 'run'),
    origin: 'https://monitor.example.org',
    port: await freePort(),
    jwt: randomBytes(32).toString('hex'),
    schedule: true,
  })
  for (let i = 0; i < 2; i++) assert.equal(await service.runMaintenance(), true)
  const {
    rows: [result],
  } = await pool.query(
    `select last_notified_at,(select count(*)::int from audit_logs where action='website_recovery') as recoveries,(select count(*)::int from website_checks) as checks from website_monitors where id=1`,
  )
  assert.deepEqual(result, { last_notified_at: null, recoveries: 1, checks: 1 })
})
