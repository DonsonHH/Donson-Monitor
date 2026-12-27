import { test } from 'node:test'
import assert from 'node:assert/strict'
import { scratch, freePort } from '../scratch.mjs'
import { initialize } from '../db.mjs'
import { serve } from '../runtime.mjs'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { request } from 'node:http'
test('candidate shows the 24h window ending at the snapshot without remote images or private checks', async (t) => {
  const cluster = await scratch()
  let app
  t.after(async () => {
    await app?.close()
    await cluster.close()
  })
  const pool = await cluster.create('monitor_historical')
  await initialize(pool)
  await pool.query(`insert into website_monitors (name,url,hide_url) values ('Historical','https://example.org',true);
 insert into website_checks(monitor_id,checked_at,ok,effective_status) values
 (1,'2020-01-02T05:00Z',true,'up'),(1,'2020-01-02T05:01Z',true,'up'),(1,'2020-01-02T05:02Z',false,'down'),
 (1,'2020-01-02T11:00Z',true,'up'),(1,'2020-01-03T01:00Z',true,'up'),
 (1,'2020-01-01T00:00Z',false,'down'); update website_checks set config_revision=(select config_revision from website_monitors where id=1)`)
  const port = await freePort(),
    host = 'snapshot.example.org'
  const get = (path) =>
    new Promise((ok, no) =>
      request({ hostname: '127.0.0.1', port, path, headers: { Host: host } }, (res) => {
        let body = ''
        res.on('data', (d) => (body += d))
        res.on('end', () => ok({ status: res.statusCode, body, headers: res.headers }))
      })
        .on('error', no)
        .end(),
    )
  app = await serve({
    pool,
    dir: join(cluster.dir, 'site'),
    port,
    origin: 'https://' + host,
    jwt: randomBytes(32).toString('hex'),
    snapshot: '2020-01-02T12:00:00.000000Z',
  })
  const sites = await get('/api/websites?hours=24')
  assert.equal(sites.status, 200)
  const [site] = JSON.parse(sites.body)
  assert.equal(site.url, null)
  assert.deepEqual(
    site.checks.map((c) => c.ok),
    [true, false, true],
  )
  assert.equal((await get('/')).headers['content-security-policy'].includes('https:'), false)
})

