import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { scratch, freePort } from '../scratch.mjs'
import { seed } from '../fixtures.mjs'
import { initialize, rpcFor } from '../db.mjs'
import { serve } from '../runtime.mjs'
import { join } from 'node:path'

test('only explicitly bound websites separate fallback failures from fresh, expired and failed primary results', async (t) => {
  const d = await scratch()
  let app
  t.after(async () => {
    await app?.close()
    await d.close()
  })
  const db = await d.create('monitor_priority')
  await initialize(db)
  const { nodes } = await seed(db)
  const source = nodes[9].uuid
  await db.query(`insert into website_monitors(name,url,agent_probe_mode,agent_probe_status_enabled,hide_url,hidden,interval_sec,grace_period_sec)
 select 'Site '||i,'https://site-'||i||'.example.org',case when i=5 then 'off' else 'country_auto' end,i<>5,i=1,i=3,120,90 from generate_series(1,5) i`)
  const policy = [1, 2, 3].map((id) => ({
    id,
    sha256: createHash('sha256')
      .update('https://site-' + id + '.example.org')
      .digest('hex'),
  }))
  const rpc = await rpcFor(db, policy)
  const row = (id) => rpc('cfm_website_monitor', { input_id: id })
  const record = async (id, category, ok, age = 0, revision) =>
    rpc('cfm_record_website_check', {
      input_check: {
        monitor_id: id,
        config_revision: revision ?? (await row(id)).config_revision,
        checked_at: new Date(Date.now() - age * 1000).toISOString(),
        source_type: category,
        source_client: category === 'agent' ? source : null,
        ok,
        effective_status: ok ? 'up' : 'down',
        effective_reason: ok ? 'status_in_expected_range' : 'timeout',
        status_code: ok ? 200 : null,
        raw_status_code: ok ? 200 : null,
        latency_ms: ok ? 32 : 9990,
        error: ok ? null : 'private transport detail',
      },
    })
  assert.equal((await row(1)).last_effective_reason, 'probe_expired')
  const initialRevision=(await row(1)).config_revision
  assert.equal(await record(1,'agent',true,1,randomBytes(16).toString('hex')),null)
  await record(1, 'agent', true, 4)
  assert.equal(await record(1,'agent',false,30), null)
  let a = await record(1, 'worker', false, 2)
  assert.equal(a.status, 'up')
  assert.equal(a.last_latency_ms, 32)
  assert.equal(a.fallback_check.ok, false)
  assert.equal(a.down_since, null)
  assert.equal((await row(1)).last_checked_at, a.last_checked_at)
  assert.ok(Date.parse(a.probe_expires_at) - Date.now() > 160000)
  await record(2, 'agent', true, 450)
  const stale = await record(2, 'worker', false)
  assert.equal(stale.status, 'pending')
  assert.equal(stale.last_effective_reason, 'probe_expired')
  assert.equal(stale.last_latency_ms, null)
  assert.equal(stale.down_since, null)
  assert.equal((await record(2, 'worker', true)).status, 'pending')
  assert.equal((await record(2, 'agent', true)).status, 'up')
  const failure = await record(3, 'agent', false)
  assert.equal(failure.status, 'down')
  assert.equal((await record(3, 'worker', true)).status, 'down')
  await db.query('update website_monitors set last_notified_at=now() where id=3')
  assert.ok((await record(3, 'agent', false)).last_notified_at)
  assert.equal((await record(3, 'agent', true)).status, 'up')
  await db.query("update website_checks set checked_at=now()-interval '10 minutes' where monitor_id=3")
  const second = await record(3, 'agent', false)
  assert.equal(second.status, 'down')
  assert.equal(second.last_notified_at, null)
  assert.equal((await record(4, 'worker', false)).status, 'down')
  assert.equal((await record(5, 'worker', false)).status, 'down')
  assert.equal((await row(4)).probe_priority, undefined)
  assert.equal((await row(5)).probe_priority, undefined)
  await db.query(
    "update website_checks set checked_at=now()-interval '5 minutes' where monitor_id=1 and source_type='agent'",
  )
  assert.equal((await row(1)).status, 'pending')
  const b = await record(1, 'agent', true)
  assert.equal(b.status, 'up')
  const count = await db.query('select count(*)::int as n from website_checks where monitor_id=1')
  assert.equal(count.rows[0].n, 3)
  const port = await freePort(),
    origin = 'http://127.0.0.1:' + port
  app = await serve({
    pool: db,
    websitePolicy: policy,
    port,
    dir: join(d.dir, 'runtime'),
    origin,
    sandbox: true,
    jwt: randomBytes(32).toString('hex'),
  })
  for (const path of [
    '/api/websites?hours=24&include_hidden=1',
    '/api/websites/1',
    '/api/websites/1/checks',
  ]) {
    const response = await fetch(origin + path)
    assert.equal(response.status, 200)
    const value = await response.json()
    const data = JSON.stringify(value)
    for (const text of [
      source,
      'private transport detail',
      'site-1.example.org',
      'site-3.example.org',
      'source_client',
      policy[0].sha256,
    ])
      assert.ok(!data.includes(text))
    if (path.endsWith('checks')) {
      assert.equal(value.length, 2)
      assert.ok(value.every((c) => c.ok))
      continue
    }
    if (Array.isArray(value)) assert.equal(value.length, 4)
    const site = Array.isArray(value) ? value.find((x) => x.id === 1) : value
    assert.equal(site.status, 'up')
    assert.equal(site.url, null)
    assert.equal(site.probe_priority, true)
    assert.equal(site.fallback_check.ok, false)
    assert.ok(site.checks.length && site.checks.every((c) => c.ok && c.source_type === 'agent'))
  }
  await db.query("update website_monitors set enabled=false,status='paused' where id=1")
  assert.equal((await row(1)).status, 'paused')
  await db.query("update website_monitors set url='https://new.example.org', enabled=true where id=1")
  assert.equal((await record(1, 'worker', false)).status, 'down')
  assert.equal((await row(1)).probe_priority, undefined)
  await db.query("update website_monitors set url='https://site-1.example.org' where id=1")
  assert.equal(await record(1,'agent',true,0,initialRevision),null)
  assert.equal((await row(1)).status,'pending')
  assert.deepEqual(await rpc('cfm_website_checks',{input_monitor_id:1,input_limit:60}),[])
})
