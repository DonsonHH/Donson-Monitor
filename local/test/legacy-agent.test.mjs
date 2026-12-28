import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { scratch, freePort } from '../scratch.mjs'
import { initialize } from '../db.mjs'
import { serve } from '../native/serve.mjs'
import { seed, report, sample } from '../fixtures.mjs'
import WebSocket from 'ws'
import { capture, restore } from '../archive.mjs'
import { once } from 'node:events'

test('old and new agents both report the assigned website, but stale IDs never follow a retarget', async (t) => {
  const db = await scratch(),
    pool = await db.create('monitor_wire')
  let app, agent
  t.after(async () => {
    agent?.terminate()
    await app?.close()
    await db.close()
  })
  await initialize(pool)
  const { nodes } = await seed(pool),
    client = nodes[0]
  await pool.query(
    `insert into website_monitors(name,url,agent_probe_mode,agent_probe_clients,agent_probe_status_enabled) values('Wire','https://wire.example.org','selected',jsonb_build_array($1::text),true)`,
    [client.uuid],
  )
  const port = await freePort(),
    origin = 'http://127.0.0.1:' + port
  app = await serve({
    pool,
    dir: join(db.dir, 'run'),
    port,
    origin,
    sandbox: true,
    jwt: randomBytes(32).toString('hex'),
  })
  const headers = { Authorization: 'Bearer ' + client.token }
  const task = async () => {
    let r = await fetch(origin + '/api/clients/policy', { headers })
    assert.equal(r.status, 200)
    let a = (await r.json()).website_probe_tasks
    assert.equal(a.length, 1)
    return a[0]
  }
  const issued = await task()
  assert.ok(issued.id >= 1000000000 && issued.id <= 2147483647)
  const input = { monitor_id: issued.id, ok: true, latency_ms: 18, effective_status: 'up', status_code: 200 }
  const count = async () =>
    (
      await pool.query(
        `select count(*)::int as n from website_checks where monitor_id=1 and source_client=$1`,
        [client.uuid],
      )
    ).rows[0].n
  const waitCount = async (n) => {
    for (let i = 0; i < 40 && (await count()) !== n; i++) await new Promise((r) => setTimeout(r, 50))
    assert.equal(await count(), n)
  }
  // Verify the 2.0.1 WebSocket wire format, then the 2.0.3 envelope including the generation.
  agent = new WebSocket(origin.replace('http:', 'ws:') + '/api/clients/report', [], {
    headers,
    origin,
    handshakeTimeout: 5000,
  })
  const received = []
  agent.on('message', (raw) => {
    const m = JSON.parse(raw)
    if (m.type === 'policy') received.push(...m.website_probe_tasks)
  })
  await once(agent, 'open')
  const send = async (check) => {
    const ack = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('No report receipt')), 5000)
      function read(raw) {
        const m = JSON.parse(raw)
        if (!['ack', 'error'].includes(m.type)) return
        clearTimeout(timer)
        agent.off('message', read)
        resolve(m.type)
      }
      agent.on('message', read)
    })
    agent.send(JSON.stringify({ type: 'report', data: { ...sample(0), website_probe_results: [check] } }))
    assert.equal(await ack, 'ack')
  }
  await send(input)
  await waitCount(1)
  assert.ok(received.some((x) => x.id === issued.id))
  await new Promise((r) => setTimeout(r, 180))
  await send({ ...input, config_revision: issued.config_revision })
  await waitCount(2)
  await send({ ...input, config_revision: '00000000-0000-4000-8000-000000000000' })
  assert.equal(await count(), 2)
  await pool.query("update website_monitors set url='https://changed.example.org' where id=1")
  const changed = await task()
  assert.notEqual(changed.id, issued.id)
  assert.notEqual(changed.config_revision, issued.config_revision)
  await send(input)
  await send({ ...input, config_revision: issued.config_revision })
  assert.equal(await count(), 2)
  assert.equal((await pool.query('select status from website_monitors where id=1')).rows[0].status, 'pending')
  const visible = await (await fetch(origin + '/api/public/websites/1')).json()
  assert.deepEqual(visible.checks, [])
  // HTTP delivery shares the same revision-aware writer once the client reconnects.
  await report(origin, client, { ...sample(0), website_probe_results: [input] })
  assert.equal(await count(), 2)
})

test('a fresh restore preserves active and retired probe IDs across edits and deletion', async (t) => {
  const cluster = await scratch()
  t.after(() => cluster.close())
  const old = await cluster.create('monitor_assignments')
  const fresh = await cluster.create('monitor_recovery')
  await initialize(old)
  await initialize(fresh)
  await seed(old)
  const active = async (pool) =>
    (
      await pool.query(`select r.wire_id from public.website_monitors m
    join monitor_local.probe_routes r on r.monitor_id=m.id and r.revision=m.config_revision order by m.id`)
    ).rows.map((x) => x.wire_id)
  await old.query(`insert into website_monitors(name,url) values ('First','https://a.example.org')`)
  const [first] = await active(old)
  await old.query(`update website_monitors set url='https://b.example.org' where id=1`)
  const [current] = await active(old)
  assert.notEqual(current, first)
  await old.query(`insert into website_monitors(name,url) values ('Deleted','https://c.example.org')`)
  const retired = (await active(old))[1]
  await old.query('delete from website_monitors where id=2')
  const key = randomBytes(32),
    file = join(cluster.dir, 'routes.signal')
  await capture(old, file, key)
  await restore(fresh, file, key)
  assert.deepEqual(await active(fresh), [current])
  const history = await fresh.query('select wire_id from monitor_local.probe_routes')
  assert.deepEqual(new Set(history.rows.map((x) => x.wire_id)), new Set([first, current, retired]))
  await fresh.query(`update website_monitors set url='https://d.example.org' where id=1`)
  assert.ok(![first, current, retired].includes((await active(fresh))[0]))
})
