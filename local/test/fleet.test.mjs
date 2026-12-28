import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import WebSocket from 'ws'
import { initialize } from '../db.mjs'
import { scratch, freePort } from '../scratch.mjs'
import { connect } from '../config.mjs'
import { sample, seed } from '../fixtures.mjs'
import { serve } from '../native/serve.mjs'

const secret = () => randomBytes(32).toString('hex')

// Use real cookie sessions, sockets and the same restricted role as an installation.
const password = secret()
let db,
  next = 0
test.after(async () => db?.close())
async function fixture(t, prepare = async () => {}) {
  db ??= await scratch()
  let app, pool
  t.after(async () => {
    await app?.close()
    await pool?.end()
  })
  const owner = await db.create('monitor_fleet_' + String.fromCharCode(97 + next++))
  await initialize(owner, next === 1 ? password : undefined)
  const { nodes, password: loginPassword } = await seed(owner)
  await prepare(owner, nodes)
  const { database, host, port: dbPort } = owner.options
  pool = connect({ database, host, port: dbPort, password, user: 'cf_monitor_worker' })
  const port = await freePort(),
    origin = `http://127.0.0.1:${port}`
  const authorized = {}
  const options = {
    pool,
    port,
    origin,
    sandbox: true,
    jwt: secret(),
    dir: db.dir,
  }
  async function login(previous = {}) {
    const res = await fetch(origin + '/api/login', {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json', ...previous },
      body: JSON.stringify({ username: 'preview', password: loginPassword }),
    })
    assert.equal(res.status, 200)
    const session = await res.json()
    return {
      Cookie: res.headers
        .getSetCookie()
        .map((v) => v.split(';')[0])
        .join('; '),
      'X-CSRF-Token': session.csrf,
    }
  }
  async function restart(snapshot) {
    await app?.close()
    app = await serve({ ...options, snapshot })
    if (!snapshot) Object.assign(authorized, await login())
    return app.services.fleet
  }
  const fleet = await restart()
  async function send(path, method = 'GET', data, auth = {}) {
    const headers = { Origin: origin, ...auth }
    if (data !== undefined) headers['Content-Type'] = 'application/json'
    const res = await fetch(origin + '/api/' + path, { method, headers, body: JSON.stringify(data) })
    return { status: res.status, body: await res.json() }
  }
  const admin = (path, method, data) => send('admin/' + path, method, data, authorized)
  return { origin, nodes, owner, send, admin, authorized, restart, login, fleet }
}

test('bootstrap reads persisted samples and strictly separates public and administrative fields', async (t) => {
  const { send, admin, nodes } = await fixture(t, async (owner) => {
    await owner.query(
      `update clients set ipv4='8.8.8.8',ipv6='::1',tags='IPv4;test;ip6<red>',token_last_used_ip='masked'`,
    )
  })
  const response = await send('public/bootstrap')
  assert.equal(response.status, 200)
  const { clients, settings } = response.body
  assert.equal(clients.length, 9)
  assert.equal(clients[0].uuid, nodes[0].uuid)
  assert.equal(clients[0].latest.ram_total, 8589934592)
  assert.equal(clients[0].latest.load, null)
  assert.equal(clients[0].has_ipv4, true)
  assert.equal(clients[0].has_ipv6, false)
  assert.equal(clients[0].tags, 'test')
  assert.equal(settings.site_title, 'Donson Monitor')
  assert.equal(JSON.stringify(response.body).includes(nodes[9].uuid), false)
  assert.doesNotMatch(JSON.stringify(response.body), /8\.8\.8\.8|internal-only-note|masked|"token|"remark"/)
  assert.equal((await send('admin/overview')).status, 401)
  const full = await admin('overview')
  assert.equal(full.status, 200)
  assert.equal(full.body.clients.length, 10)
  assert.equal(full.body.clients[9].hidden, true)
  assert.equal(full.body.clients[0].remark, 'internal-only-note')
  assert.equal(full.body.clients[0].ipv4, '8.8.8.8')
  assert.doesNotMatch(JSON.stringify(full.body), /"token"|token_hash|sha256:|masked/)
})

const bearer = (node) => ({ Authorization: 'Bearer ' + node.token })
test('unavailable measurements and measured zero survive live, restart and history reads', async (t) => {
  const { send, nodes, restart } = await fixture(t)
  const node = nodes[0]
  const values = {
    cpu: null,
    gpu: null,
    ram: null,
    ram_total: null,
    swap: 0,
    swap_total: 0,
    net_in: null,
    net_out: null,
    net_total_up: 0,
    net_total_down: 0,
    process_count: null,
    connections: 0,
    connections_udp: null,
  }
  const submit = (body) => send('clients/report', 'POST', body, bearer(node))
  for (const cpu of [undefined, 'broken', -1, 101])
    assert.equal((await submit({ ...values, cpu })).status, 400)
  assert.equal((await submit(values)).status, 200)
  const inspect = (point) => {
    for (const [key, value] of Object.entries(values)) assert.equal(point[key], value, key)
  }
  inspect((await send('public/bootstrap')).body.clients[0].latest)
  await restart()
  inspect((await send('public/bootstrap')).body.clients[0].latest)
  inspect((await send('public/nodes/' + node.uuid + '/history')).body.samples.at(-1))
})
test('a valid report acknowledges only validated measurements and persists them across restarts', async (t) => {
  const { send, admin, nodes, restart } = await fixture(t)
  const node = nodes[1]
  const submit = (body, auth) => send('clients/report', 'POST', body, auth)
  const payload = {
    ...sample(1),
    cpu: 0,
    net_out: null,
    net_in: 0,
    connections: null,
    load: null,
    temp: null,
    disk: null,
    disk_total: null,
    uptime: null,
    timestamp: Date.now(),
    arbitrary: 'unexpected-field',
    ipv4: '1.1.1.1',
    basic_info: {
      name: 'changed-host',
      cpu_name: 'Test CPU',
      os: 'Test OS',
      arch: 'arm64',
      ipv6: '2001:4860:4860::8888',
      token: 'secret-result',
    },
    gpus: [
      {
        device_index: 0,
        device_name: 'GPU 0',
        mem_total: 4567,
        mem_used: 3456,
        utilization: 41,
        temperature: 39,
        secret: 'secret-result',
      },
    ],
  }
  assert.equal((await submit(payload)).status, 401)
  assert.equal((await submit(payload, { Authorization: 'Bearer ' + secret() })).status, 401)
  assert.equal((await submit({ reports: [payload, {}] }, bearer(node))).status, 400)
  assert.equal((await submit({ reports: Array(301).fill({ cpu: 2 }) }, bearer(node))).status, 400)
  const sent = await submit(payload, bearer(node))
  assert.equal(sent.status, 200)
  assert.equal(sent.body.success, true)
  const view = await send('public/bootstrap')
  const shown = view.body.clients[1]
  assert.equal(shown.name, 'TYO-02')
  assert.equal(shown.os, 'Test OS')
  assert.equal(shown.has_ipv4, true)
  assert.equal(shown.has_ipv6, true)
  assert.equal(shown.status, 'online')
  assert.equal(shown.latest.cpu, 0)
  assert.equal(shown.latest.temp, null)
  assert.equal(shown.latest.load, null)
  assert.equal(shown.latest.disk, null)
  assert.equal(shown.latest.uptime, null)
  assert.equal(shown.latest.gpus[0].mem_used, 3456)
  assert.doesNotMatch(
    JSON.stringify(view.body),
    /unexpected-field|1\.1\.1\.1|secret-result|changed-host|2001:4860/,
  )
  assert.equal((await admin('overview')).body.clients[1].ipv4, '1.1.1.1')
  await restart()
  const retained = (await send('public/bootstrap')).body.clients[1]
  assert.equal(retained.latest.cpu, 0)
  assert.equal(retained.latest.time, shown.latest.time)
  assert.equal(retained.latest.gpus[0].device_name, 'GPU 0')
  assert.equal(retained.latest.load, null)
  assert.equal(retained.latest.disk, null)
  assert.equal(retained.latest.net_out, null)
  assert.equal(retained.latest.connections, null)
  assert.equal(retained.latest.net_in, 0)
  const history = await send('public/nodes/' + node.uuid + '/history?hours=1')
  assert.equal(history.body.samples.at(-1).net_out, null)
  assert.equal(history.body.samples.at(-1).net_in, 0)
})

test('history is ordered, bounded, and cannot mix hidden nodes or unassigned ping targets', async (t) => {
  const { send, admin, nodes } = await fixture(t, async (owner, nodes) => {
    await owner.query(
      `insert into ping_tasks(name,target,type,clients,all_clients) values
      ('Transit','https://hidden-target.example.test','http','[]',1),
      ('Private path','private-target.example.test','icmp',jsonb_build_array($1::text),0)`,
      [nodes[9].uuid],
    )
    await owner.query(
      `insert into ping_records(client,task_id,time,value) values ($1,1,now()-interval '2 minutes',11)`,
      [nodes[0].uuid],
    )
    await owner.query(
      `insert into ping_snapshots(client,time,values_json) values ($1,now()-interval '1 minute','{"1":-1,"2":17}')`,
      [nodes[0].uuid],
    )
    await owner.query(
      `insert into records(client,time,cpu) select $1,now()-i*interval '1 second',i%100 from generate_series(1,1000) i`,
      [nodes[0].uuid],
    )
  })
  const path = (i) => `nodes/${nodes[i].uuid}/history`
  const response = await send('public/' + path(0) + '?hours=1')
  assert.equal(response.status, 200)
  const { samples, pings, hours } = response.body
  assert.equal(hours, 1)
  assert.ok(samples.length > 2 && samples.length <= 720)
  assert.ok(samples.every((s, i) => !i || s.time >= samples[i - 1].time))
  assert.equal(samples.at(-1).cpu, 1)
  assert.equal(pings.length, 1)
  assert.equal(pings[0].count, 2)
  assert.equal(pings[0].lost, 1)
  assert.equal(pings[0].mean_ms, 11)
  assert.deepEqual(
    pings[0].points.map((x) => x.value),
    [11, -1],
  )
  assert.doesNotMatch(JSON.stringify(response.body), /Private path|example\.test|internal-only-note/)
  assert.equal((await send('public/' + path(9))).status, 404)
  assert.equal((await send('public/' + path(8) + '?hours=1000')).status, 400)
  assert.equal((await admin(path(9))).status, 200)
})

test('Go policy and batch telemetry preserve client-specific tasks, replay identity and delayed results', async (t) => {
  const { send, nodes, restart } = await fixture(t, async (owner, nodes) => {
    await owner.query(`update clients set traffic_reset_day=27 where uuid=$1`, [nodes[0].uuid])
    await owner.query(
      `insert into ping_tasks(name,target,type,clients,all_clients) values
      ('Core','example.test','icmp',jsonb_build_array($1::text,$2::text),0),
      ('Other','private-target.example.test:443','tcp',jsonb_build_array($2::text),0)`,
      [nodes[0].uuid, nodes[9].uuid],
    )
  })
  const actor = bearer(nodes[0])
  const policy = await send('clients/policy', 'GET', undefined, actor)
  assert.equal(policy.status, 200)
  assert.equal(policy.body.type, 'policy')
  assert.equal(policy.body.mode, 'idle')
  assert.equal(policy.body.report_interval_sec, 120)
  assert.equal(policy.body.traffic_reset_day, 27)
  assert.equal(policy.body.ping_tasks.length, 1)
  assert.equal(policy.body.ping_tasks[0].interval_sec, 120)
  assert.equal(JSON.stringify(policy.body).includes(nodes[9].uuid), false)
  assert.equal((await send('clients/policy?token=invalid')).status, 401)
  const now = Date.now() - 1000
  const first = {
    ...sample(0),
    cpu: 23,
    timestamp: now - 119000,
    ping_results: [
      { task_id: 1, value: 32.7 },
      { task_id: 2, value: 44 },
    ],
  }
  const next = { ...sample(0), cpu: 56, timestamp: now, ping_results: [{ task_id: 1, value: -1 }] }
  const submit = (data) => send('clients/report', 'POST', data, actor)
  const batch = { reports: [first, next] }
  const responses = await Promise.all([submit(batch), submit(batch), submit(batch)])
  assert.ok(responses.every((r) => r.status === 200 && r.body.success))
  await restart()
  assert.equal((await submit(batch)).body.success, true)
  assert.equal((await submit(first)).body.success, true)
  const hist = (await send(`public/nodes/${nodes[0].uuid}/history?hours=1`)).body
  assert.equal(hist.samples.filter((s) => Date.parse(s.time) >= now - 119000).length, 2)
  assert.deepEqual(
    hist.pings[0].points.map((p) => p.value),
    [33, -1],
  )
  assert.equal((await send('public/bootstrap')).body.clients[0].latest.cpu, 56)
  const privateHistory = (await send(`public/nodes/${nodes[1].uuid}/history?hours=1`)).body
  assert.deepEqual(privateHistory.pings, [])
})

function connectWire(t, origin, path, headers = {}) {
  const ws = new WebSocket(origin.replace('http:', 'ws:') + '/api/' + path, [], {
    origin,
    headers,
    handshakeTimeout: 4000,
  })
  const frames = []
  ws.on('message', (raw) => frames.push(JSON.parse(raw)))
  t.after(() => ws.terminate())
  async function read(match) {
    for (let i = 0; i < 160; i++) {
      const index = frames.findIndex(match)
      if (index !== -1) return frames.splice(index, 1)[0]
      await delay(25)
    }
    throw Error(`Missing frame. Received ${frames.map((x) => x.type).join(',')}`)
  }
  return { ws, frames, read }
}

test('real-time scopes have independent snapshots, prompt revocation and automatic active/idle policies', async (t) => {
  const { origin, send, nodes, authorized } = await fixture(t)
  const agent = connectWire(t, origin, 'clients/report', bearer(nodes[1]))
  const offlinePolicy = await agent.read((x) => x.type === 'policy')
  assert.equal(offlinePolicy.mode, 'idle')
  const pub = connectWire(t, origin, 'public/live', authorized)
  const first = await pub.read((x) => x.type === 'snapshot')
  assert.equal(first.clients.length, 9)
  assert.equal(JSON.stringify(first).includes(nodes[9].uuid), false)
  const active = await agent.read((x) => x.type === 'policy' && x.mode === 'active')
  assert.equal(active.report_interval_sec, 3)
  assert.equal(active.report_now, true)
  const admin = connectWire(t, origin, 'admin/live', authorized)
  assert.equal((await admin.read((x) => x.type === 'snapshot')).clients.length, 10)
  agent.ws.send(
    JSON.stringify({
      type: 'report',
      data: { ...sample(1), cpu: 67.891, ipv4: '8.8.8.8', token: 'secret-raw' },
    }),
  )
  await agent.read((x) => x.type === 'ack')
  const changed = await pub.read(
    (x) => x.type === 'delta' && x.clients.some((row) => row.latest?.cpu === 67.891),
  )
  assert.equal(changed.clients.length, 1)
  assert.equal(changed.clients[0].status, 'online')
  assert.doesNotMatch(JSON.stringify(changed), /8\.8\.8\.8|secret-raw|internal-only-note/)
  agent.ws.send(
    JSON.stringify({
      type: 'reports',
      reports: [
        { ...sample(1), cpu: 19 },
        { ...sample(1), cpu: 41 },
      ],
    }),
  )
  await agent.read((x) => x.type === 'ack')
  await send('clients/report', 'POST', { ...sample(9), cpu: 97 }, bearer(nodes[9]))
  const privateChange = await admin.read(
    (x) => x.type === 'delta' && x.clients.some((r) => r.uuid === nodes[9].uuid),
  )
  assert.equal(privateChange.clients.find((r) => r.uuid === nodes[9].uuid).latest.cpu, 97)
  assert.equal(JSON.stringify(pub.frames).includes(nodes[9].uuid), false)
  const closed = once(admin.ws, 'close')
  assert.equal((await send('logout', 'POST', {}, authorized)).status, 200)
  assert.equal((await closed)[0], 4401)
  pub.ws.close()
  const idle = await agent.read((x) => x.type === 'policy' && x.mode === 'idle')
  assert.equal(idle.viewer_count, 0)
  assert.equal(idle.report_interval_sec, 120)
})

test('node lifecycle protects issuance, activation, rotation, hiding and irreversible removal', async (t) => {
  const { send, admin, origin, nodes } = await fixture(t)
  const pub = connectWire(t, origin, 'public/live')
  await pub.read((x) => x.type === 'snapshot')
  const create = (data) => admin('nodes', 'POST', data)
  assert.equal((await create({ name: '   ' })).status, 400)
  assert.equal((await create({ name: 'No credentials', token: secret() })).status, 400)
  const created = await create({
    name: 'Everywhere',
    traffic_reset_day: 23,
    traffic_limit_type: 'max',
    traffic_limit: 99999,
    remark: 'Secret note',
    public_remark: 'Reachable',
    hidden: true,
    price: -1,
    billing_cycle: 30,
    group: 'Test',
  })
  assert.equal(created.status, 200)
  const { client, token } = created.body
  const id = client.uuid,
    path = 'nodes/' + id,
    headers = bearer({ token })
  assert.equal(client.status, 'unknown')
  assert.equal(client.latest, null)
  assert.equal(client.traffic_reset_day, 23)
  assert.equal(client.remark, 'Secret note')
  assert.match(token, /^[a-f0-9]{64}$/)
  assert.equal(JSON.stringify((await admin('overview')).body).includes(token), false)
  const agent = connectWire(t, origin, 'clients/report', headers)
  assert.equal((await agent.read((x) => x.type === 'policy')).traffic_reset_day, 23)
  await send('clients/report', 'POST', sample(2), headers)
  assert.equal((await send('public/' + path + '/history')).status, 404)
  assert.equal((await admin(path, 'PATCH', { traffic_reset_day: 32 })).status, 400)
  assert.equal(
    (await admin(path, 'PATCH', { name: 'London', hidden: false, traffic_reset_day: 11 })).status,
    200,
  )
  const visible = await pub.read((x) => x.type === 'snapshot' && x.clients.some((n) => n.uuid === id))
  assert.doesNotMatch(JSON.stringify(visible), /Secret note|"token/)
  assert.equal(visible.clients.find((n) => n.uuid === id).latest.cpu != null, true)
  assert.equal((await agent.read((x) => x.type === 'policy' && x.traffic_reset_day === 11)).type, 'policy')
  const order = [id, ...nodes.map((n) => n.uuid)]
  assert.equal((await admin('nodes/order', 'PUT', { uuids: order.slice(1) })).status, 409)
  assert.equal((await admin('nodes/order', 'PUT', { uuids: order })).status, 200)
  assert.equal((await send('public/bootstrap')).body.clients[0].uuid, id)
  await pub.read((x) => x.type === 'snapshot' && x.clients[0]?.uuid === id)
  assert.equal((await admin('nodes/visibility', 'POST', { uuids: [id], hidden: true })).status, 200)
  await pub.read((x) => x.type === 'snapshot' && !x.clients.some((n) => n.uuid === id))
  await send('clients/report', 'POST', { ...sample(0), cpu: 15 }, headers)
  const closed = once(agent.ws, 'close')
  const rotation = await admin(path + '/rotate', 'POST', {})
  assert.equal(rotation.status, 200)
  assert.notEqual(rotation.body.token, token)
  assert.equal((await closed)[0], 1008)
  assert.equal((await send('clients/report', 'POST', sample(0), headers)).status, 401)
  const renewed = bearer(rotation.body)
  assert.equal((await send('clients/report', 'POST', sample(0), renewed)).status, 200)
  assert.equal((await admin(path + '/history', 'DELETE')).status, 200)
  assert.deepEqual((await admin(path + '/history')).body.samples, [])
  assert.equal((await admin(path, 'DELETE')).status, 200)
  assert.equal((await admin(path + '/history')).status, 404)
  assert.equal((await send('clients/policy', 'GET', undefined, renewed)).status, 401)
  assert.equal(JSON.stringify(pub.frames).includes(id), false)
  const audit = (await admin('audit')).body.entries
  assert.ok(audit.length >= 7)
  assert.ok(!JSON.stringify(audit).includes(token) && !JSON.stringify(audit).includes(rotation.body.token))
})

test('ping administration validates public destinations, preserves old target attribution and rejects retired results', async (t) => {
  const { send, admin, nodes } = await fixture(t)
  const create = (data) => admin('ping', 'POST', data)
  const initial = {
    name: 'Test link',
    type: 'tcp',
    target: 'example.org:443',
    clients: [nodes[1].uuid],
    all_clients: false,
  }
  for (const [type, target] of [
    ['tcp', 'localhost:443'],
    ['icmp', '127.0.0.1'],
    ['http', 'http://[::1]/'],
    ['tcp', 'example.org:443/extra'],
    ['http', 'http://user:pass@example.org/'],
    ['icmp', '0177.0.0.1'],
  ]) {
    assert.equal((await create({ ...initial, type, target })).status, 400)
  }
  assert.equal((await create({ ...initial, clients: ['not-a-node'] })).status, 400)
  const result = await create(initial)
  assert.equal(result.status, 200)
  const { id } = result.body.task
  assert.equal(result.body.task.interval_sec, 120)
  const other = await create({
    ...initial,
    name: 'Other',
    type: 'icmp',
    target: 'example.org',
    all_clients: true,
  })
  const otherId = other.body.task.id
  assert.equal((await admin('ping/order', 'PUT', { ids: [otherId, id] })).status, 200)
  assert.deepEqual(
    (await admin('ping')).body.tasks.map((t) => t.id),
    [otherId, id],
  )
  const idPath = 'ping/' + id
  const policy = async (i) =>
    (await send('clients/policy', 'GET', undefined, bearer(nodes[i]))).body.ping_tasks
  assert.deepEqual(
    (await policy(0)).map((t) => t.id),
    [otherId],
  )
  assert.deepEqual(
    (await policy(1)).map((t) => t.id),
    [otherId, id],
  )
  const report = async (task, value, stamp) =>
    send(
      'clients/report',
      'POST',
      {
        ...sample(1),
        timestamp: stamp,
        ping_results: [
          { task_id: task, value },
          { task_id: otherId, value: 77 },
        ],
      },
      bearer(nodes[1]),
    )
  const stamp = Date.now() - 245_000
  await report(id, 48, stamp)
  const edit = await admin(idPath, 'PATCH', { target: 'new.example.org:443' })
  assert.equal(edit.status, 200)
  assert.equal(edit.body.previous_id, id)
  const next = edit.body.task.id
  assert.notEqual(next, id)
  assert.deepEqual(
    (await admin('ping?archived=1')).body.tasks.map((t) => t.id),
    [id],
  )
  assert.deepEqual(
    (await policy(1)).map((t) => t.id),
    [otherId, next],
  )
  await report(id, 99, stamp + 120_000)
  await report(next, 15, stamp + 240_000)
  const history = async (path) => (await admin(path + '/history?hours=24')).body.series
  const old = await history(idPath)
  assert.equal(old[0].uuid, nodes[1].uuid)
  assert.deepEqual(
    old[0].points.map((p) => p.value),
    [48],
  )
  assert.deepEqual(
    (await history('ping/' + next))[0].points.map((p) => p.value),
    [15],
  )
  assert.equal((await admin(idPath, 'DELETE')).status, 200)
  assert.equal((await admin(idPath + '/history')).status, 404)
  assert.equal((await history('ping/' + otherId))[0].count, 3)
  assert.equal((await admin('nodes/' + nodes[1].uuid, 'DELETE')).status, 200)
  assert.deepEqual(
    (await admin('ping?archived=1')).body.tasks.map((t) => t.id),
    [next],
  )
})

test('history guard pauses storage, never live updates, and reopens below the recovery threshold', async (t) => {
  const { owner, send, nodes, fleet } = await fixture(t, async (owner) => {
    await owner.query(`update settings set value='1000' where key='record_high_watermark_rows'`)
  })
  const submit = (cpu) => send('clients/report', 'POST', { ...sample(0), cpu }, bearer(nodes[0]))
  assert.equal(fleet.status().history.blocked, true)
  assert.equal(fleet.status().history.rows, 2880)
  assert.ok(fleet.status().history.estimatedBytes > 0)
  assert.equal((await submit(1)).body.persisted, false)
  assert.equal((await send('public/bootstrap')).body.clients[0].latest.cpu, 1)
  await owner.query(`update settings set value='3300' where key='record_high_watermark_rows'`)
  await fleet.invalidate()
  assert.equal(fleet.status().history.blocked, true)
  await owner.query(`update settings set value='4000' where key='record_high_watermark_rows'`)
  await fleet.invalidate()
  assert.equal(fleet.status().history.blocked, false)
  assert.equal((await submit(2)).body.persisted, true)
  assert.equal((await send(`public/nodes/${nodes[0].uuid}/history`)).body.samples.at(-1).cpu, 2)
  await owner.query(`update settings set value='false' where key='record_enabled'`)
  await fleet.invalidate()
  assert.equal(fleet.status().history.enabled, false)
  assert.equal((await submit(3)).body.persisted, false)
  assert.equal((await send('public/bootstrap')).body.clients[0].latest.cpu, 3)
})

// Optional interop run. Compile only the real agent's non-test files in a temporary
// directory. No host discovery, telemetry collection, network targets or downloads.
if (process.env.MONITOR_GO_WIRE === '1')
  test('Go probe can decode policy and deliver HTTP and socket envelopes across reconnects', async (t) => {
    const { copyFile, writeFile, readdir, mkdtemp, rm } = await import('node:fs/promises')
    const { fileURLToPath } = await import('node:url')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { execFile } = await import('node:child_process')
    const { promisify } = await import('node:util')
    const { origin, nodes, send } = await fixture(t)
    const code = `package main
import ("testing"; "time"; "encoding/json"; "net/http"; "os"; "strings")
func TestNativeLoopback(t *testing.T) {
  serverURL=os.Getenv("MONITOR_SYNTHETIC_ORIGIN")
  if !strings.HasPrefix(serverURL,"http://127.0.0.1:") {t.Fatal("loopback only")}
  token=os.Getenv("MONITOR_SYNTHETIC_TOKEN")
  p,err:=fetchAgentPolicy()
  if err!=nil || p.Type!="policy" || p.ReportIntervalSec!=120 {t.Fatal("policy")}
  assertCPU:=func(value float64) {
    resp,err:=http.Get(serverURL+"/api/public/bootstrap")
    if err!=nil {t.Fatal("read")};defer resp.Body.Close()
    var result struct {Clients []struct {Latest struct {CPU float64}}}
    if json.NewDecoder(resp.Body).Decode(&result)!=nil || len(result.Clients)<1 || result.Clients[0].Latest.CPU!=value {t.Fatal("HTTP snapshot")}
  }
  var reports []Report
  if json.Unmarshal([]byte(\`[{"cpu":20.75,"ram":2048,"ram_total":4096},{"cpu":49.25,"ram":2050,"ram_total":4096}]\`),&reports)!=nil {t.Fatal("wire fixture")}
  sendHTTPReports(reports)
  assertCPU(49.25)
  for i:=0;i<2;i++ {
    endpoint,err:=webSocketEndpoint(serverURL,token)
    if err!=nil {t.Fatal("endpoint")}
    c,err:=connectWebSocket(endpoint,token)
    if err!=nil {t.Fatal("open")}
    c.conn.SetReadDeadline(time.Now().Add(6*time.Second))
    if sendWebSocketReports(c,reports[:i+1])!=nil {t.Fatal("write")}
    ack,policy:=false,false
    for !ack || !policy {var m serverMessage; if c.conn.ReadJSON(&m)!=nil {c.Close();t.Fatal("ack or policy")};if m.Type=="ack"{ack=true};if m.Type=="policy"{policy=true}}
    c.Close();assertCPU([]float64{20.75,49.25}[i])
  }
}`
    const source = process.env.MONITOR_GO_SOURCE || fileURLToPath(new URL('../../agent/', import.meta.url))
    const temp = await mkdtemp(join(tmpdir(), 'monitor-wire-'))
    t.after(() => rm(temp, { recursive: true, force: true, maxRetries: 3 }))
    for (const file of await readdir(source))
      if (!file.endsWith('_test.go') && (/\.go$/.test(file) || ['go.mod', 'go.sum'].includes(file)))
        await copyFile(join(source, file), join(temp, file))
    await writeFile(join(temp, 'native_wire_test.go'), code)
    const env = {
      ...process.env,
      GOPROXY: 'off',
      GOTOOLCHAIN: 'local',
      GOWORK: 'off',
      MONITOR_SYNTHETIC_ORIGIN: origin,
      MONITOR_SYNTHETIC_TOKEN: nodes[0].token,
    }
    await promisify(execFile)(
      'go',
      ['test', '-mod=readonly', '-count=1', '-run', '^TestNativeLoopback$', '.'],
      { cwd: temp, env, timeout: 120000, windowsHide: true },
    ).catch((e) => {
      const log = String(e.stdout || '') + String(e.stderr || '')
      throw Error(log.replaceAll(nodes[0].token, '[redacted]').slice(-500) || 'Go interop unavailable')
    })
    assert.equal((await send('public/bootstrap')).body.clients[0].latest.cpu, 49.25)
  })

test('replacing or signing out one browser revokes only its private stream, and stale cookies fail', async (t) => {
  const { origin, send, nodes, authorized, login } = await fixture(t)
  const device = await login()
  const other = connectWire(t, origin, 'admin/live', device)
  const current = connectWire(t, origin, 'admin/live', authorized)
  await Promise.all([other, current].map((stream) => stream.read((x) => x.type === 'snapshot')))
  const replaced = once(current.ws, 'close')
  const newer = await login(authorized)
  assert.equal((await replaced)[0], 4401)
  assert.equal((await send('admin/overview', 'GET', undefined, authorized)).status, 401)
  assert.equal(other.ws.readyState, WebSocket.OPEN)
  const fresh = connectWire(t, origin, 'admin/live', newer)
  await fresh.read((x) => x.type === 'snapshot')
  const ended = once(fresh.ws, 'close')
  assert.equal((await send('logout', 'POST', {}, newer)).status, 200)
  assert.equal((await ended)[0], 4401)
  assert.equal((await send('admin/overview', 'GET', undefined, newer)).status, 401)
  assert.equal((await send('admin/overview', 'GET', undefined, device)).status, 200)
  await send('clients/report', 'POST', { ...sample(9), cpu: 55.7 }, bearer(nodes[9]))
  await other.read((x) => x.type === 'delta' && x.clients.some((n) => n.latest?.cpu === 55.7))
})

test('old and revision-aware Go website results remain separate across a retarget with history recording off', async (t) => {
  const { origin, send, admin, nodes } = await fixture(t, async (owner) => {
    await owner.query(`update settings set value='false' where key='record_enabled'`)
  })
  const node = nodes[9]
  const agent = connectWire(t, origin, 'clients/report', bearer(node))
  await agent.read((x) => x.type === 'policy')
  const created = await admin('websites', 'POST', {
    name: 'Wire',
    url: 'https://private-target.example.test',
    hide_url: true,
    agent_probe_mode: 'selected',
    agent_probe_clients: [node.uuid],
    agent_probe_status_enabled: true,
  })
  assert.equal(created.status, 200)
  const path = 'websites/' + created.body.id
  const policy = async () =>
    (await agent.read((x) => x.type === 'policy' && x.website_probe_tasks.length)).website_probe_tasks[0]
  const first = await policy()
  const report = async (id, stamp, rev) => {
    agent.ws.send(
      JSON.stringify({
        type: 'report',
        data: {
          ...sample(9),
          timestamp: stamp,
          website_probe_results: [
            {
              monitor_id: id,
              config_revision: rev,
              ok: true,
              latency_ms: 13,
              effective_status: 'up',
              status_code: 200,
              raw_status_code: 200,
              error: 'unsafe untrusted detail',
            },
          ],
        },
      }),
    )
    await agent.read((x) => x.type === 'ack')
  }
  const instant = Date.now() - 9000
  await report(first.id, instant)
  await report(first.id, instant, first.config_revision)
  const observed = (await send('public/' + path)).body
  assert.equal(observed.checks.length, 1)
  assert.equal(observed.status, 'up')
  assert.equal(observed.url, null)
  assert.equal(JSON.stringify(observed).includes(node.uuid), false)
  assert.doesNotMatch(JSON.stringify(observed), /private-target|unsafe untrusted detail/)
  const update = await admin(path, 'PATCH', {
    config_revision: first.config_revision,
    url: 'https://other.example.test',
  })
  assert.equal(update.status, 200)
  const second = await policy()
  assert.notEqual(first.id, second.id)
  await report(first.id, instant + 2000)
  await report(second.id, instant + 3000, first.config_revision)
  assert.equal((await send('public/' + path)).body.samples, 0)
  await report(second.id, instant + 4000, second.config_revision)
  assert.equal((await send('public/' + path)).body.samples, 1)
  assert.equal((await admin(path + '/history')).body.checks.length, 1)
  assert.equal((await admin('nodes/' + node.uuid, 'DELETE')).status, 409)
  assert.equal((await admin(path)).body.config_revision, second.config_revision)
})

test('a stale report cannot mask a disconnect and frozen snapshots never advertise a live connection', async (t) => {
  const { send, nodes, restart, origin } = await fixture(t)
  const node = nodes[0],
    start = Date.now()
  t.mock.timers.enable({ apis: ['Date'], now: start })
  const pub = connectWire(t, origin, 'public/live')
  await pub.read((x) => x.type === 'snapshot')
  const post = (stamp, cpu) =>
    send('clients/report', 'POST', { ...sample(0), timestamp: stamp, cpu, report_interval: 3 }, bearer(node))
  const client = async () => (await send('public/bootstrap')).body.clients[0]
  await post(start, 37)
  await pub.read(
    (x) => x.type === 'delta' && x.clients.some((n) => n.uuid === node.uuid && n.status === 'online'),
  )
  t.mock.timers.setTime(start + 181000)
  assert.equal((await client()).status, 'offline')
  await pub.read(
    (x) => x.type === 'delta' && x.clients.some((n) => n.uuid === node.uuid && n.status === 'offline'),
  )
  await post(start - 60000, 99)
  assert.equal((await client()).latest.cpu, 37)
  assert.equal((await client()).status, 'offline')
  await post(start + 181000, 71)
  assert.equal((await client()).status, 'online')
  pub.ws.close()
  const when = new Date().toISOString()
  await restart(when)
  const snapshot = (await send('public/bootstrap')).body
  assert.equal(snapshot.snapshot, when)
  assert.equal(snapshot.clients[0].latest.cpu, 71)
  assert.ok(snapshot.clients.every((c) => c.status === 'unknown'))
  assert.equal((await post(start + 181001, 70)).status, 423)
})

test('explicit activity resumes a quiet viewer, but a hidden machine never creates a public delta', async (t) => {
  const { send, nodes, origin } = await fixture(t)
  const start = Date.now()
  t.mock.timers.enable({ apis: ['Date'], now: start })
  const agent = connectWire(t, origin, 'clients/report', bearer(nodes[0]))
  await agent.read((x) => x.type === 'policy')
  const viewer = connectWire(t, origin, 'public/live')
  await viewer.read((x) => x.type === 'snapshot')
  await agent.read((x) => x.type === 'policy' && x.mode === 'active')
  await send('clients/report', 'POST', sample(9), bearer(nodes[9]))
  await delay(250)
  assert.equal(viewer.frames.length, 0)
  t.mock.timers.setTime(start + 125000)
  await agent.read((x) => x.type === 'policy' && x.mode === 'idle')
  viewer.ws.send(JSON.stringify({ type: 'active' }))
  await agent.read((x) => x.type === 'policy' && x.mode === 'active' && x.report_now)
})

test('legacy bearer-only clients work, but neither hash strings nor excess authentication failures are accepted', async (t) => {
  const { send, nodes, admin } = await fixture(t, async (owner, nodes) => {
    await owner.query('update clients set token=$1,token_hash=null where uuid=$2', [
      nodes[0].token,
      nodes[0].uuid,
    ])
  })
  const policy = (token) => send('clients/policy', 'GET', undefined, bearer({ token }))
  assert.equal((await policy(nodes[0].token)).status, 200)
  assert.equal((await policy('sha256:' + nodes[0].token)).status, 401)
  for (let i = 1; i < 6; i++) assert.equal((await policy(secret())).status, 401)
  assert.equal((await policy(secret())).status, 429)
  assert.equal((await policy(nodes[0].token)).status, 200)
  assert.equal((await send('clients/register', 'POST', {})).status, 410)
  const newToken = (await admin(`nodes/${nodes[0].uuid}/rotate`, 'POST', {})).body.token
  assert.equal((await policy(newToken)).status, 200)
  assert.notEqual((await policy(nodes[0].token)).status, 200)
})

test('reconnected probes keep check times independent from the new host sample', async (t) => {
  const { nodes, send, admin, restart } = await fixture(t)
  const node = nodes[0]
  const actor = bearer(node)
  const ping = (
    await admin('ping', 'POST', { type: 'icmp', target: 'example.org', name: 'Timed', all_clients: true })
  ).body.task
  const site = (
    await admin('websites', 'POST', {
      url: 'https://timed.example.test',
      name: 'Timed',
      agent_probe_mode: 'selected',
      agent_probe_clients: [node.uuid],
    })
  ).body
  const policy = (await send('clients/policy', 'GET', undefined, actor)).body
  const probe = policy.website_probe_tasks.find((task) => task.name === 'Timed')
  const now = Date.now() - 2000
  const submit = (time, measured_at, value) =>
    send(
      'clients/report',
      'POST',
      {
        ...sample(0),
        timestamp: time,
        ping_results: [{ task_id: ping.id, value, measured_at }],
        website_probe_results: [
          {
            monitor_id: probe.id,
            ok: true,
            effective_status: 'up',
            status_code: 200,
            latency_ms: value,
            measured_at,
          },
        ],
      },
      actor,
    )
  const website = async () => (await admin(`websites/${site.id}`)).body
  const points = async () => (await send(`public/nodes/${node.uuid}/history?hours=1`)).body.pings[0].points
  const delayed = now - 900000
  assert.equal((await submit(now, delayed, 11)).status, 200)
  assert.equal((await website()).samples, 0)
  assert.equal(Date.parse((await points())[0].time), delayed)
  for (const invalid of [null, 'oops', now + 900000]) await submit(now + 10, invalid, 30)
  assert.equal((await website()).samples, 0)
  const measured = now - 20000
  await submit(now + 20, measured, 22)
  await restart()
  await submit(now + 30, measured, 95)
  const result = await website()
  assert.equal(result.samples, 1)
  assert.equal(Date.parse(result.checks[0].checked_at), measured)
  assert.deepEqual(
    (await points()).map((point) => [Date.parse(point.time), point.value]),
    [
      [delayed, 11],
      [measured, 22],
    ],
  )
  await submit(now + 40, undefined, 40)
  assert.equal(Date.parse((await website()).checks[0].checked_at), now + 40)
})

test('a retried or early ping cannot inflate the series, while an on-time repeated loss remains meaningful', async (t) => {
  const { nodes, send, restart, admin } = await fixture(t)
  const {
    body: { task },
  } = await admin('ping', 'POST', { type: 'icmp', target: 'example.org', name: 'Loss', all_clients: true })
  const start = Date.now() - 260000,
    node = nodes[0]
  const submit = (seconds, value) =>
    send(
      'clients/report',
      'POST',
      { ...sample(0), timestamp: start + seconds * 1000, ping_results: [{ task_id: task.id, value }] },
      bearer(node),
    )
  await submit(0, 41)
  await submit(3, 99)
  await submit(119, -1)
  await restart()
  await submit(120, 12)
  await submit(238, -1)
  const result = (await send('public/nodes/' + node.uuid + '/history?hours=1')).body.pings[0]
  assert.equal(result.count, 3)
  assert.deepEqual(
    result.points.map((p) => p.value),
    [41, -1, -1],
  )
  assert.equal(result.lost, 2)
})

test('first trustworthy region observation refreshes affected country-based assignments on other sockets', async (t) => {
  const { origin, nodes, send } = await fixture(t, async (owner, nodes) => {
    await owner.query(`update clients set region='' where uuid=$1`, [nodes[0].uuid])
    await owner.query(
      `insert into website_monitors(name,url,agent_probe_mode,agent_probe_limit) values ('Auto','https://auto.example.test','country_auto',3)`,
    )
  })
  const japan = connectWire(t, origin, 'clients/report', bearer(nodes[1]))
  const first = await japan.read((x) => x.type === 'policy')
  assert.equal(first.website_probe_tasks.length, 1)
  const result = await send(
    'clients/report',
    'POST',
    { ...sample(0), basic_info: { region: 'JP' } },
    bearer(nodes[0]),
  )
  assert.equal(result.status, 200)
  await japan.read((x) => x.type === 'policy' && x.website_probe_tasks.length === 0)
})

test('a slower active policy gives live nodes time to report without reviving expired ones', async (t) => {
  const { send, admin, nodes, origin } = await fixture(t)
  const start = Date.now()
  t.mock.timers.enable({ apis: ['Date'], now: start })
  const viewer = connectWire(t, origin, 'public/live')
  await viewer.read((x) => x.type === 'snapshot')
  const agent = connectWire(t, origin, 'clients/report', bearer(nodes[0]))
  await agent.read((x) => x.type === 'policy' && x.mode === 'active' && x.report_interval_sec === 3)
  const submit = (i, timestamp = Date.now(), interval = 3) =>
    send(
      'clients/report',
      'POST',
      {
        ...sample(i),
        timestamp,
        report_interval: interval,
      },
      bearer(nodes[i]),
    )
  const status = async () => (await send('public/bootstrap')).body.clients.slice(0, 3).map((n) => n.status)
  await submit(1, start - 25000)
  t.mock.timers.setTime(start + 31000)
  await submit(0)
  await submit(2)
  assert.deepEqual(await status(), ['online', 'offline', 'online'])
  const save = async (values) =>
    admin('settings', 'PATCH', { revision: (await admin('settings')).body.revision, values })
  assert.equal((await save({ live_poll_active_interval_sec: 60 })).status, 200)
  const updated = await agent.read((x) => x.type === 'policy' && x.report_interval_sec === 60)
  t.mock.timers.setTime(start + 32000)
  await submit(2) // Last sample prepared before receiving the update.
  t.mock.timers.setTime(start + 80000)
  assert.deepEqual(await status(), ['online', 'offline', 'online'])
  await submit(1, start - 15000, 30) // Newer than its last sample but already 95 seconds old.
  assert.deepEqual(await status(), ['online', 'offline', 'online'])
  assert.equal(updated.report_now, true)
  await save({ site_title: 'New title' })
  assert.equal((await agent.read((x) => x.type === 'policy')).report_now, false)
  t.mock.timers.setTime(start + 215000)
  assert.deepEqual(await status(), ['offline', 'offline', 'offline'])
})

test('an in-flight fast report cannot make an idle probe look offline before its next scheduled sample', async (t) => {
  const { send, nodes, origin } = await fixture(t)
  const start = Date.now()
  t.mock.timers.enable({ apis: ['Date'], now: start })
  const agent = connectWire(t, origin, 'clients/report', bearer(nodes[1]))
  await agent.read((x) => x.type === 'policy')
  const publicView = connectWire(t, origin, 'public/live')
  await publicView.read((x) => x.type === 'snapshot')
  await agent.read((x) => x.type === 'policy' && x.mode === 'active')
  publicView.ws.close()
  await agent.read((x) => x.type === 'policy' && x.mode === 'idle')
  const fast = { type: 'report', data: { ...sample(1), report_interval: 3, timestamp: start } }
  agent.ws.send(JSON.stringify(fast))
  await agent.read((x) => x.type === 'ack')
  t.mock.timers.setTime(start + 95000)
  assert.equal((await send('public/bootstrap')).body.clients[1].status, 'online')
})

test('an unlimited bandwidth contract survives editing and rejects malformed values', async (t) => {
  const { admin, nodes } = await fixture(t)
  const path = 'nodes/' + nodes[0].uuid
  for (const value of [
    'bandwidth:0Mbps',
    'bandwidth:4e1Mbps',
    'bandwidth:10.5Gbps:more',
    'bandwidth:-1Mbps',
    'bandwidth:unlimited',
  ])
    assert.equal((await admin(path, 'PATCH', { traffic_limit_type: value })).status, 400)
  assert.equal(
    (await admin(path, 'PATCH', { traffic_limit_type: 'bandwidth:2.5Gbps', traffic_limit: 0 })).status,
    200,
  )
  const reading = await admin('overview', 'GET')
  assert.equal(
    reading.body.clients.find((n) => n.uuid === nodes[0].uuid).traffic_limit_type,
    'bandwidth:2.5Gbps',
  )
})

test('reading deltas omit stable metadata and refresh it when probe details change', async (t) => {
  const { origin, send, nodes } = await fixture(t)
  const report = async (cpu, version) => {
    const res = await send('clients/report', 'POST', { ...sample(0), cpu, version }, bearer(nodes[0]))
    assert.equal(res.status, 200)
    assert.deepEqual(Object.keys(res.body).sort(), ['persisted', 'success'])
  }
  await report(3, 'first')
  const pub = connectWire(t, origin, 'public/live')
  const initial = await pub.read((x) => x.type === 'snapshot')
  assert.equal(initial.clients[0].version, 'first')
  await report(4, 'first')
  const brief = await pub.read((x) => x.type === 'delta' && x.clients[0]?.latest?.cpu === 4)
  assert.deepEqual(Object.keys(brief.clients[0]).sort(), ['last_seen', 'latest', 'status', 'uuid'])
  await report(5, 'second')
  const full = await pub.read((x) => x.type === 'delta' && x.clients[0]?.latest?.cpu === 5)
  assert.equal(full.clients[0].version, 'second')
  assert.equal(full.clients[0].uuid, initial.clients[0].uuid)
})
