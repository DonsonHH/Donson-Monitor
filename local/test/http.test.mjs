import { test } from 'node:test'
import assert from 'node:assert/strict'
import { scratch, freePort } from '../scratch.mjs'
import { initialize } from '../db.mjs'
import { serve } from '../runtime.mjs'
import { seed, report, sample } from '../fixtures.mjs'
import WebSocket from 'ws'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
test('real local worker exposes public data without credentials', async (t) => {
  const db = await scratch()
  let app
  t.after(async () => {
    await app?.close()
    await db.close()
  })
  const pool = await db.create('monitor_http')
  await initialize(pool)
  const { nodes, password } = await seed(pool)
  await pool.query(
    "insert into website_monitors(name,url,status,hide_url) values ('Example','https://masked.example.org','up',true)",
  )
  await pool.query(
    "insert into website_checks(monitor_id,config_revision,checked_at,ok,effective_status,source_type,source_client) select id,config_revision,now(),true,'up','agent',$1 from website_monitors where id=1",
    [nodes[9].uuid],
  )
  const port = await freePort()
  const host = '127.0.0.1:' + port,
    origin = 'http://' + host
  const options = {
    pool,
    port,
    origin,
    dir: join(db.dir, 'runtime'),
    jwt: randomBytes(32).toString('hex'),
    sandbox: true,
  }
  app = await serve(options)
  const r = await fetch(origin + '/api/public/bootstrap')
  assert.equal(r.status, 200)
  const first = await r.json()
  assert.equal(first.clients.length, 9)
  const verifyPublic = (data) => {
    const text = JSON.stringify(data)
    assert.ok(
      !text.includes(nodes[9].uuid) &&
        !text.includes('internal-only-note') &&
        !/"(?:token|token_hash|token_last_used_ip|token_last_used_at|remark)"\s*:/.test(text),
    )
  }
  verifyPublic(first)
  const post = (p, body, headers = {}) =>
    fetch(origin + p, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin, ...headers },
      body: JSON.stringify(body),
    })
  const login = await post('/api/login', { username: 'preview', password })
  assert.equal(login.status, 200)
  const Cookie = login.headers
    .getSetCookie()
    .map((v) => v.split(';')[0])
    .join('; ')
  assert.ok(Cookie.includes('cf_monitor_session='))
  const csrf = Cookie.match(/cf_monitor_csrf=([^;]+)/)[1]
  const admin = { Cookie, 'X-CSRF-Token': csrf }
  // Both the scoped UI and older clients requesting the whole settings object must omit credentials.
  const privateValues = {
    telegram_bot_token: randomBytes(18).toString('hex'), telegram_chat_id: '-100012345679',
    email_smtp_username: 'test-sender@example.org', email_smtp_password: randomBytes(16).toString('hex'), webhook_secret: randomBytes(16).toString('hex'),
    webhook_password: randomBytes(16).toString('hex'), webhook_url: 'https://hooks.example.org/' + randomBytes(16).toString('hex'),
    webhook_headers_json: JSON.stringify({'X-Lab-Key':randomBytes(16).toString('hex')}),
  }
  const settingsUrl = '/api/admin/settings'
  const save = async payload => assert.equal((await post(settingsUrl,payload,admin)).status,200)
  await save(privateValues)
  const readSettings = async suffix => {
    const res=await fetch(origin+settingsUrl+suffix,{headers:admin})
    assert.equal(res.status,200)
    const data=await res.json()
    for (const [key,value] of Object.entries(privateValues)) {
      assert.ok(!(key in data), 'plaintext returned for '+key)
      assert.ok(!JSON.stringify(data).includes(value))
      assert.equal(data[key.replace('_json','')+'_set'],'true')
    }
    return data
  }
  const scoped=await readSettings('?scope=notification')
  await readSettings('')
  await readSettings('?refresh=1')
  await save({webhook_url:'',webhook_secret:'',telegram_bot_token:scoped.telegram_bot_token_preview,
    email_smtp_password:scoped.email_smtp_password_preview,telegram_chat_id:'',webhook_headers_json:'',webhook_password:''})
  await readSettings('?scope=notification')
  await save(Object.fromEntries(Object.keys(privateValues).map(k=>[k.replace('_json','')+'_clear',true])))
  const cleared=await (await fetch(origin+settingsUrl+'?scope=notification',{headers:admin})).json()
  for(const key of Object.keys(privateValues)) assert.equal(cleared[key.replace('_json','')+'_set'],'false',key)
  await pool.query(`insert into website_checks(monitor_id,checked_at,ok,effective_status,source_type,source_client,latency_ms,error)
    select 1,now()-n*interval '1 hour',true,'up','agent',$1,n,'private transport' from generate_series(1,63) n`,[nodes[9].uuid])
  const timeline = origin+'/api/admin/websites/1/history'
  assert.equal((await fetch(timeline)).status,401)
  assert.equal((await fetch(timeline+'?before=0',{headers:admin})).status,400)
  assert.equal((await fetch(timeline+'?before=9223372036854775808',{headers:admin})).status,400)
  const archive = await (await fetch(timeline,{headers:admin})).json()
  assert.equal(archive.checks.length,60)
  assert.ok(archive.checks.every(row => row.unversioned && !('source_client' in row) && !('error' in row)))
  verifyPublic(archive)
  const older = await (await fetch(timeline+'?before='+archive.next,{headers:admin})).json()
  assert.equal(older.checks.length,3)
  assert.equal(older.next,null)
  assert.equal(new Set([...archive.checks,...older.checks].map(row=>row.checked_at)).size,63)
  assert.equal((await (await fetch(origin+'/api/admin/websites/1/checks',{headers:admin})).json()).length,1)
  const storage = await (await fetch(origin + '/api/admin/local-storage', { headers: admin })).json()
  assert.ok(storage.database_bytes > storage.history_bytes && storage.history_bytes > 0)
  assert.equal((await fetch(origin + '/api/admin/local-storage')).status, 401)
  const all = await (await fetch(origin + '/api/public/bootstrap?include_hidden=1', { headers: admin })).json()
  assert.equal(all.clients.length, 10)
  for (const endpoint of ['/api/websites', '/api/websites/1']) {
    const publicData = await (await fetch(origin + endpoint)).json()
    const adminData = await (await fetch(origin + endpoint + '?include_hidden=1', { headers: admin })).json()
    assert.ok(JSON.stringify(adminData).includes(nodes[9].uuid))
    verifyPublic(publicData)
    assert.ok(!JSON.stringify(publicData).includes('masked.example.org'))
  }
  assert.equal((await post('/api/admin/clients/add', { name: 'Test' }, { Cookie })).status, 403)
  assert.equal((await post('/api/admin/clients/add', { name: 'Test' }, admin)).status, 200)
  assert.equal((await post('/api/clients/report', { cpu: 3 })).status, 401)
  assert.equal((await report(origin, nodes[0], { ...sample(0), cpu: 12.345 })).success, true)
  await report(origin, nodes[9])
  const live = await (await fetch(origin + '/api/live/clients')).json()
  verifyPublic(live)
  assert.ok(live.online.includes(nodes[0].uuid))
  const wsOrigin = origin.replace('http:', 'ws:')
  const open = async (path, protocols, headers, predicate) => {
    const s = new WebSocket(wsOrigin + path, protocols, { headers, origin, handshakeTimeout: 4000 })
    t.after(() => s.terminate())
    const receive = new Promise((ok, no) => {
      const timer = setTimeout(() => no(Error('Socket message missing')), 5000)
      s.on('error', () => {
        clearTimeout(timer)
        no(Error('Socket failed'))
      })
      s.on('message', (raw) => {
        const m = JSON.parse(raw)
        if (predicate(m)) {
          clearTimeout(timer)
          ok(m)
        }
      })
    })
    receive.catch(() => {})
    await once(s, 'open')
    return { s, receive }
  }
  const viewer = async () => {
    const { token } = await (await fetch(origin + '/api/ws/live-token')).json()
    return open('/api/ws/live', ['cf-monitor-viewer', token], {}, (m) => m.type === 'snapshot')
  }
  const v = await viewer()
  verifyPublic(await v.receive)
  const agent = await open(
    '/api/clients/report',
    [],
    { Authorization: 'Bearer ' + nodes[1].token },
    (m) => m.type === 'ack',
  )
  agent.s.send(JSON.stringify({ type: 'report', data: sample(1) }))
  assert.equal((await agent.receive).type, 'ack')
  v.s.terminate()
  const reconnected = await viewer()
  const snapshot = await reconnected.receive
  verifyPublic(snapshot)
  assert.ok(snapshot.online.includes(nodes[1].uuid))
  reconnected.s.terminate()
  agent.s.terminate()
  const again = await open(
    '/api/clients/report',
    [],
    { Authorization: 'Bearer ' + nodes[1].token },
    (m) => m.type === 'ack',
  )
  again.s.send(JSON.stringify({ type: 'report', data: { ...sample(1), cpu: 67.891 } }))
  await again.receive
  const latest = await (await fetch(origin + '/api/live/clients')).json()
  assert.equal(latest.data[nodes[1].uuid].cpu, 67.891)
  again.s.terminate()
  await delay(150)
  const history = await (await fetch(origin + '/api/recent/' + nodes[0].uuid + '?limit=2')).json()
  assert.ok(history.some((r) => r.cpu === 12.345))
  for (let i = 0; i < 5; i++) await post('/api/login', { username: 'blocked', password: 'invalid' })
  assert.equal((await post('/api/login', { username: 'blocked', password: 'invalid' })).status, 429)
  await app.close()
  app = await serve(options)
  const durable = await (await fetch(origin + '/api/recent/' + nodes[0].uuid + '?limit=2')).json()
  assert.ok(durable.some((r) => r.cpu === 12.345))
  assert.equal((await post('/api/login', { username: 'blocked', password: 'invalid' })).status, 429)
  assert.equal((await fetch(origin + '/api/admin/clients', { headers: admin })).status, 200)
  assert.equal((await fetch(origin + '/api/admin/clients')).status, 401)
  // Existing private viewers must lose access even if their browser ignores the logout signal.
  await report(origin, nodes[9])
  const publicTab = await viewer()
  verifyPublic(await publicTab.receive)
  const { token: viewerToken } = await (await fetch(origin + '/api/ws/live-token')).json()
  const privateTab = await open(
    '/api/ws/live?include_hidden=1',
    ['cf-monitor-viewer', viewerToken],
    { Cookie },
    (m) => m.type === 'snapshot',
  )
  assert.ok((await privateTab.receive).online.includes(nodes[9].uuid))
  const delivered = []
  privateTab.s.on('message', (raw) => delivered.push(JSON.parse(raw)))
  assert.equal((await post('/api/logout', {}, admin)).status, 200)
  for (let i = 0; i < 40 && privateTab.s.readyState === WebSocket.OPEN; i++) await delay(50)
  // workerd can leave the underlying TCP transport half-open while the close handshake completes.
  assert.ok([WebSocket.CLOSING, WebSocket.CLOSED].includes(privateTab.s.readyState))
  assert.ok(delivered.some((message) => message.type === 'viewer_expired'))
  const messages = delivered.length
  await report(origin, nodes[9])
  await delay(150)
  assert.equal(delivered.length, messages)
  assert.equal(publicTab.s.readyState, WebSocket.OPEN)
  assert.equal((await fetch(origin + '/api/admin/clients', { headers: admin })).status, 401)
  publicTab.s.terminate()
  privateTab.s.terminate()
})
