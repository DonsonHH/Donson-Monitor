import { test } from 'node:test'
import assert from 'node:assert/strict'
import { scratch, freePort } from '../scratch.mjs'
import { initialize } from '../db.mjs'
import { serve } from '../native/serve.mjs'

test('throughput averages each machine before summing and never includes a hidden or future sample', async (t) => {
  const sb = await scratch()
  let app
  t.after(async () => {
    await app?.close()
    await sb.close()
  })
  const pool = await sb.create('monitor_network')
  await initialize(pool)
  await pool.query(`insert into clients(uuid,name,hidden) values ('a','One',0),('b','Two',0),('c','Hidden',1);
     insert into records(client,time,net_in,net_out) values ('a','2025-12-01T11:50:02Z',1,4),('a','2025-12-01T11:50:08Z',3,6),
      ('b','2025-12-01T11:50:08Z',2,13),('b','2025-12-01T12:01Z',900,999),('b','2025-12-01T10:00Z',99,99),('c','2025-12-01T11:50:02Z',90,90)`)
  const port = await freePort(),
    origin = 'http://127.0.0.1:' + port
  app = await serve({ pool, origin, port, modules: {}, snapshot: '2025-12-01T12:00:00.000000Z' })
  const get = (hours) => fetch(origin + '/api/public/throughput?hours=' + hours)
  const result = await get(1)
  assert.equal(result.status, 200)
  const data = await result.json()
  assert.equal(data.samples.length, 1)
  assert.deepEqual([data.samples[0].down, data.samples[0].up, data.samples[0].reporters], [4, 18, 2])
  assert.equal((await get('abc')).status, 400)
  await pool.query(`update clients set hidden=1 where uuid='b'`)
  const reduced = await (await get(1)).json()
  assert.equal(reduced.samples[0].down, 2)
})
