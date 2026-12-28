import test, { before, after } from 'node:test'
import { once } from 'node:events'
import WebSocket from 'ws'
import { createIdentity } from '../native/identity/index.mjs'
import assert from 'node:assert/strict'
import { randomBytes, createHash } from 'node:crypto'
import { scratch, freePort } from '../scratch.mjs'
import { seed } from '../fixtures.mjs'
import { initialize } from '../db.mjs'
import { connect } from '../config.mjs'
import { serve } from '../native/serve.mjs'
import { createChecks } from '../native/checks/index.mjs'

const root = '/api/admin/websites'
const publicSites = '/api/public/websites'
const label = 'https://first.example.org/'
const sha256 = (value) => createHash('sha256').update(value).digest('hex')
const secret = () => randomBytes(32).toString('hex')

let cluster,
  sequence = 0
const password = secret()
before(async () => {
  cluster = await scratch()
})
after(async () => {
  await cluster?.close()
})

async function fixture(t, io = {}) {
  let app, pool
  t.after(async () => {
    await app?.close()
    await pool?.end()
  })
  const owner = await cluster.create('monitor_checks_' + String.fromCharCode(97 + sequence++))
  await initialize(owner, sequence === 1 ? password : undefined)
  const { nodes, password: ownerPassword } = await seed(owner)
  const { host, port: pgPort, database } = owner.options
  pool = connect({ host, port: pgPort, database, user: 'cf_monitor_worker', password })
  const port = await freePort(),
    origin = 'http://127.0.0.1:' + port
  let invalidations = 0
  const online = new Map()
  const modules = {
    identity: createIdentity,
    fleet: () => ({
      invalidate: () => {
        invalidations++
      },
      online: () => online,
      isOnline: (uuid) => online.has(uuid),
      ready: () => true,
    }),
    checks: (s) => createChecks(s, io),
  }
  app = await serve({
    pool,
    port,
    origin,
    sandbox: true,
    modules: io.complete ? undefined : modules,
    jwt: secret(),
    websitePolicy: [{ id: 1, sha256: sha256(label) }],
  })
  const login = await fetch(origin + '/api/login', {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'preview', password: ownerPassword }),
  })
  assert.equal(login.status, 200)
  const { csrf } = await login.json()
  const cookie = login.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ')
  const call = async (method, path, body, status = 200, guest = false) => {
    const headers = { 'Content-Type': 'application/json', Origin: origin }
    if (!guest) Object.assign(headers, { Cookie: cookie, 'X-CSRF-Token': csrf })
    const reply = await fetch(origin + path, { method, headers, body: JSON.stringify(body) })
    const value = await reply.json()
    assert.equal(reply.status, status, method + ' ' + path + ' ' + JSON.stringify(value))
    return value
  }
  return {
    owner,
    origin,
    nodes,
    online,
    audits: async () => (await call('GET', '/api/admin/audit')).entries,
    checks: app.services.checks,
    pool,
    call,
    invalidations: () => invalidations,
    get: (path, status, guest) => call('GET', path, undefined, status, guest),
    post: (path, body, status) => call('POST', path, body, status),
    patch: (path, body, status) => call('PATCH', path, body, status),
  }
}

test('only a signed-in owner may manage a site, visitors get a projection with bounded current checks', async (t) => {
  const { get, post, patch, call, invalidations, audits } = await fixture(t)
  await get(root, 401, true)
  assert.deepEqual((await get(publicSites)).websites, [])
  const first = await post(root, { name: 'First', url: label, hide_url: true })
  assert.equal(first.status, 'pending')
  assert.equal(first.url, label)
  const second = await post(root, { name: 'Second', url: 'https://second.example.org', hidden: true })
  const list = await get(publicSites + '?include_hidden=true', 200, true)
  assert.equal(list.websites.length, 1)
  assert.equal(list.websites[0].url, null)
  assert.equal(list.websites[0].samples, 0)
  assert.deepEqual(list.websites[0].checks, [])
  assert.doesNotMatch(
    JSON.stringify(list),
    /first\.example|second\.example|Second|config_revision|source_client|agent_probe/,
  )
  await get(publicSites + '/' + second.id, 404, true)
  await post(root, { name: 'Bad', url: 'http://localhost:443' }, 400)
  await post(root, { name: 'Bad', url: 'http://[::ffff:127.0.0.1]' }, 400)
  await patch(root + '/' + first.id, { hidden: 'false' }, 400)
  await patch(root + '/' + first.id, { config_revision: second.config_revision, hidden: true }, 409)
  const paused = await patch(root + '/' + first.id, {
    enabled: false,
    config_revision: first.config_revision,
  })
  assert.notEqual(paused.config_revision, first.config_revision)
  assert.equal(paused.status, 'paused')
  await post(root + '/reorder', { ids: [second.id, first.id] })
  assert.deepEqual(
    (await get(root)).websites.map((s) => s.name),
    ['Second', 'First'],
  )
  await post(root + '/reorder', { ids: [first.id] }, 409)
  await call('DELETE', root + '/' + second.id, {})
  await get(root + '/' + second.id, 404)
  assert.ok(invalidations() >= 3)
  assert.ok((await audits()).some((x) => x.action === 'website_add'))
  assert.doesNotMatch(JSON.stringify(await audits()), /example\.org/)
})

test('old and new probes share only current assignments; late results and hidden telemetry are isolated', async (t) => {
  const { nodes, post, get, patch, checks, owner } = await fixture(t)
  const { uuid } = nodes[9]
  const original = await post(root, {
    name: 'Edge',
    url: label,
    hide_url: true,
    agent_probe_mode: 'selected',
    agent_probe_clients: [uuid],
  })
  const [task] = await checks.tasks(uuid)
  assert.ok(task.id >= 1000000000 && task.id <= 2147483647)
  assert.equal(task.config_revision, original.config_revision)
  assert.deepEqual(await checks.tasks(nodes[0].uuid), [])
  const result = {
    monitor_id: task.id,
    ok: true,
    effective_status: 'up',
    status_code: 200,
    latency_ms: 25,
    effective_reason: 'privacy decoy',
    error: 'private-message',
  }
  await checks.report(nodes[0].uuid, [result])
  await checks.report(uuid, [{ ...result, config_revision: 'invalid' }])
  const current = () => get(publicSites + '/' + original.id)
  assert.equal((await current()).status, 'pending')
  await checks.report(uuid, [result, result])
  const up = await current()
  assert.equal(up.status, 'up')
  assert.equal(up.probe_priority, true)
  assert.equal(up.checks.length, 1)
  assert.equal(up.source_type, 'agent')
  assert.equal(up.checks[0].effective_reason, 'status_in_expected_range')
  assert.doesNotMatch(JSON.stringify(up), /private-message|privacy decoy|first\.example|source_client/)
  await checks.report(uuid, [{ ...result, config_revision: task.config_revision }])
  assert.equal((await current()).checks.length, 2)
  await owner.query('insert into website_checks(monitor_id,checked_at,ok) values($1,now(),false)', [
    original.id,
  ])
  const changed = await patch(root + '/' + original.id, { url: 'https://other.example.org/' })
  const [other] = await checks.tasks(uuid)
  assert.notEqual(other.id, task.id)
  assert.notEqual(changed.config_revision, task.config_revision)
  await checks.report(uuid, [
    result,
    { ...result, monitor_id: other.id, config_revision: task.config_revision },
  ])
  assert.equal((await current()).checks.length, 0)
  const old = await get(root + '/' + original.id + '/history')
  assert.equal(old.checks.length, 3)
  assert.equal(old.checks.filter((x) => x.unversioned).length, 1)
  await get(root + '/' + original.id + '/history?before=0', 400)
  const automatic = await post(root, {
    name: 'Auto',
    url: 'https://auto.example.org',
    agent_probe_mode: 'country_auto',
    agent_probe_limit: 2,
  })
  assert.equal((await checks.tasks(nodes[0].uuid))[0].config_revision, automatic.config_revision)
  assert.equal((await checks.tasks(nodes[2].uuid)).length, 0)
  assert.equal((await checks.tasks(uuid)).length, 1)
  await patch(root + '/' + original.id, { enabled: false })
  assert.deepEqual(await checks.tasks(uuid), [])
})

test('direct failures remain separate from fresh remote results and expired primaries wait for review', async (t) => {
  const { nodes, post, get, owner, checks, patch } = await fixture(t, {
    lookup: async () => [{ address: '8.8.8.8' }],
    request: async () => {
      throw Object.assign(Error('private'), { code: 'ETIMEDOUT' })
    },
  })
  const { uuid } = nodes[0]
  const bound = await post(root, {
    name: 'Primary',
    url: label,
    agent_probe_mode: 'selected',
    agent_probe_clients: [uuid],
    grace_period_sec: 60,
  })
  const direct = await post(root, { name: 'Local', url: 'https://direct.example.org' })
  const [task] = await checks.tasks(uuid)
  await checks.report(uuid, [
    { monitor_id: task.id, ok: true, effective_status: 'up', status_code: 200, latency_ms: 23 },
  ])
  const check = () => post(root + '/' + bound.id + '/check', {})
  const primary = await check()
  assert.equal(primary.status, 'up')
  assert.equal(primary.last_latency_ms, 23)
  assert.equal(primary.fallback_check.ok, false)
  assert.equal(primary.fallback_check.effective_reason, 'timeout')
  assert.equal(primary.checks.length, 1)
  assert.equal(primary.samples, 1)
  const local = await post(root + '/' + direct.id + '/check', {})
  assert.equal(local.status, 'down')
  assert.equal(local.last_effective_reason, 'timeout')
  assert.equal(local.fallback_check, null)
  await owner.query(
    "update website_checks set checked_at=now()-interval '10 minutes' where source_type='agent'",
  )
  const expired = await get(publicSites + '/' + bound.id)
  assert.equal(expired.status, 'pending')
  assert.equal(expired.last_effective_reason, 'probe_expired')
  assert.equal(expired.last_latency_ms, null)
  assert.equal(expired.down_since, null)
  await checks.report(uuid, [
    {
      monitor_id: task.id,
      ok: false,
      effective_status: 'down',
      effective_reason: 'tls_error',
      latency_ms: 200,
    },
  ])
  const failed = await get(publicSites + '/' + bound.id)
  assert.equal(failed.status, 'down')
  assert.equal(failed.last_effective_reason, 'tls_error')
  await patch(root + '/' + bound.id, { enabled: false })
  await post(root + '/' + bound.id + '/check', {}, 409)
})

test('owners can change a subset of alert rules atomically and keep disabled rules and private channels separate', async (t) => {
  const { get, post, call, nodes, patch, audits } = await fixture(t)
  const alerts = '/api/admin/alerts'
  await get(alerts, 401, true)
  assert.deepEqual(await get(alerts), { offline: [], expiry: [], load: [] })
  const one = nodes[0].uuid,
    two = nodes[1].uuid
  await call('PUT', alerts + '/offline', {
    items: [
      { client: one, enable: true, grace_period: 300 },
      { client: two, enable: true, grace_period: 360 },
    ],
  })
  await call('PUT', alerts + '/offline', { items: [{ client: one, enable: false, grace_period: 60 }] })
  const old = await get(alerts)
  assert.equal(old.offline.find((row) => row.client === one).enable, false)
  assert.equal(old.offline.find((row) => row.client === two).grace_period, 360)
  await call(
    'PUT',
    alerts + '/offline',
    {
      items: [
        { client: one, enable: true, grace_period: 300 },
        { client: 'nonexistent', enable: true, grace_period: 300 },
      ],
    },
    409,
  )
  assert.deepEqual(await get(alerts), old)
  await call('PUT', alerts + '/expiry', { items: [{ client: two, enable: true, advance_days: 1 }] })
  const cpu = { name: 'CPU', metric: 'cpu', clients: [two], threshold: 90, ratio: 0.75, interval_min: 10 }
  await post(alerts + '/load', { ...cpu, metric: 'unexpected' }, 400)
  await post(alerts + '/load', { ...cpu, clients: [one, one] }, 400)
  const rule = await post(alerts + '/load', cpu)
  assert.equal(rule.threshold, 90)
  const changed = await patch(alerts + '/load/' + rule.id, { threshold: 95 })
  assert.equal(changed.threshold, 95)
  assert.deepEqual(changed.clients, [two])
  const all = await get(alerts)
  assert.equal(all.expiry[0].advance_days, 1)
  assert.equal(all.load.length, 1)
  await call('DELETE', alerts + '/load/' + rule.id, {})
  assert.deepEqual((await get(alerts)).load, [])
  await post(alerts + '/test', {}, 409)
  assert.ok((await audits()).some((item) => item.action === 'load_edit'))
})

test('direct checks respect their interval, stay fresh through the next scan, and survive short retention', async (t) => {
  let requests = 0
  const { checks, post, get, owner } = await fixture(t, {
    testing: true,
    lookup: async () => [{ address: '8.8.4.4' }],
    request: async () => {
      requests++
      return { status: 200 }
    },
  })
  const intervals = [60, 180, 300, 86400]
  for (const seconds of intervals)
    await post(root, {
      name: `Every ${seconds}`,
      url: label + seconds,
      interval_sec: seconds,
      timeout_sec: 30,
      grace_period_sec: 30,
    })
  await checks.tick({ checksOnly: true })
  assert.equal(requests, 4)
  await owner.query(`update website_checks w set checked_at=now()-(m.interval_sec-5)*interval '1 second'
    from website_monitors m where w.monitor_id=m.id`)
  await owner.query(
    `update website_monitors m set last_checked_at=w.checked_at from website_checks w where w.monitor_id=m.id`,
  )
  await owner.query(
    "insert into settings(key,value) values ('record_preserve_time','1') on conflict(key) do update set value='1'",
  )
  await checks.tick()
  assert.equal(requests, 4, 'scanning more often must not over-poll')
  assert.equal((await owner.query('select 1 from website_checks')).rowCount, 3)
  await checks.tick({ checksOnly: true })
  assert.equal(requests, 4, 'a pruned row must not reset a daily schedule')
  const daily = (await get(publicSites)).websites.at(-1)
  assert.equal(daily.samples, 0)
  assert.equal(daily.status, 'up')
  await owner.query(`update website_checks w set checked_at=now()-(m.interval_sec+41)*interval '1 second'
    from website_monitors m where w.monitor_id=m.id`)
  assert.equal((await get(publicSites)).websites.filter((row) => row.status === 'up').length, 4)
  await checks.tick({ checksOnly: true })
  assert.equal(requests, 7)
  await owner.query(
    "update website_monitors set last_checked_at=now()-interval '25 hours' where interval_sec=86400",
  )
  assert.equal((await get(publicSites)).websites.at(-1).status, 'pending')
  await checks.tick({ checksOnly: true })
  assert.equal(requests, 8)
})

test('a short history window does not discard the last fresh remote success or start early confirmations', async (t) => {
  let sent = 0
  const { owner, checks, get, post } = await fixture(t, {
    testing: true,
    lookup: async () => [{ address: '8.8.4.4' }],
    request: async () => {
      sent++
      return { status: 200 }
    },
  })
  const site = await post(root, {
    name: 'Daily',
    url: label,
    agent_probe_mode: 'country_auto',
    interval_sec: 86400,
  })
  await owner.query(
    "insert into settings(key,value) values ('record_preserve_time','1') on conflict(key) do update set value='1'",
  )
  await owner.query(
    `insert into website_checks(monitor_id,config_revision,checked_at,ok,source_type,latency_ms)
    select $1::bigint,$2::uuid,now()-n*interval '1 hour',n>2,'agent',n from generate_series(2,6)n
    union all select $1,$2,now()-interval '4 hours',false,'worker',5`,
    [site.id, site.config_revision],
  )
  await checks.tick()
  const view = await get(publicSites + '/' + site.id)
  assert.equal(view.status, 'up')
  assert.equal(view.last_latency_ms, 3)
  assert.equal(view.fallback_check?.ok, false)
  assert.equal((await owner.query('select id from website_checks')).rowCount, 3)
  await checks.tick({ checksOnly: true })
  assert.equal(sent, 0)
})

test('a website edit returns its transaction snapshot without a fallible second read', async (t) => {
  const { pool, owner, post, patch } = await fixture(t)
  const query = pool.query.bind(pool)
  pool.query = (text, ...args) => {
    if (String(text).includes('with selected as materialized')) throw Error('post-commit read unavailable')
    return query(text, ...args)
  }
  const site = await post(root, { name: 'First', url: label, agent_probe_mode: 'country_auto' })
  const edited = await patch(root + '/' + site.id, { name: 'Second', config_revision: site.config_revision })
  assert.equal(edited.name, 'Second')
  assert(edited.probe_assignment.assigned > 0)
  assert.equal((await owner.query('select 1 from website_monitors')).rowCount, 1)
})

test('scheduler coalesces runs, bounds probes, prunes expired data and never schedules sandbox output', async (t) => {
  let active = 0,
    peak = 0,
    requests = 0
  const { checks, post, get, owner, nodes } = await fixture(t, {
    testing: true,
    lookup: async () => [{ address: '8.8.4.4' }],
    request: async () => {
      active++
      peak = Math.max(active, peak)
      requests++
      await new Promise((done) => setTimeout(done, 30))
      active--
      return { status: 200 }
    },
  })
  for (let i = 0; i < 6; i++) await post(root, { name: 'Batch ' + i, url: `https://batch-${i}.example.org/` })
  await post(root, { name: 'Not scheduled', url: 'https://disabled.example.org/', enabled: false })
  await owner.query("insert into records (client,time) values ($1,now()-interval '8 day')", [nodes[0].uuid])
  await owner.query(
    "insert into login_rate_limits(bucket,failures,first_failed_at,last_failed_at,locked_until) values('expired',3,now()-interval '2 days',now()-interval '2 days',null), ('locked',3,now()-interval '2 days',now()-interval '2 days',now()+interval '1 hour')",
  )
  await Promise.all([checks.tick(), checks.tick(), checks.tick()])
  assert.equal(requests, 6)
  assert.ok(peak <= 4 && peak > 1)
  assert.equal(checks.status().checked, 6)
  assert.equal(checks.status().running, false)
  assert.ok(checks.status().pruned >= 2)
  assert.equal(checks.status().last_error, null)
  assert.deepEqual(
    (await owner.query("select bucket from login_rate_limits where bucket in ('expired','locked')")).rows,
    [{ bucket: 'locked' }],
  )
  assert.equal((await get(publicSites)).websites.filter((row) => row.status === 'up').length, 6)
  const { pruned, last_pruned_at } = checks.status()
  await checks.tick()
  assert.equal(requests, 6)
  assert.equal(checks.status().pruned, pruned)
  assert(Date.parse(last_pruned_at) > 0)
  assert.equal(checks.status().last_pruned_at, last_pruned_at)
})

test('alerting confirms offline intervals, preserves per-target cooldowns and reconciles a remote recovery once', async (t) => {
  const sent = []
  const { owner, online, nodes, checks, call, post, get, audits } = await fixture(t, {
    testing: true,
    send: async (_settings, e) => {
      sent.push(e)
      return true
    },
    lookup: async () => [{ address: '8.8.8.8' }],
    request: async () => ({ status: 503 }),
  })
  const first = nodes[0].uuid,
    second = nodes[1].uuid
  await owner.query(
    `update settings set value=case key when 'notification_method' then 'webhook' when 'enable_ip_change_notification' then 'true' when 'offline_confirm_rounds' then '2' else 'https://receiver.example.org/test' end where key in ('notification_method','enable_ip_change_notification','offline_confirm_rounds','webhook_url')`,
  )
  // Older databases omit the setting. The scheduler must use the same two-round default as the editor.
  await owner.query("delete from settings where key='offline_confirm_rounds'")
  await owner.query("update clients set expired_at=now()+interval '6 days' where uuid=$1", [first])
  await call('PUT', '/api/admin/alerts/offline', {
    items: [
      { client: first, enable: true, grace_period: 60 },
      { client: second, enable: true, grace_period: 60 },
    ],
  })
  await call('PUT', '/api/admin/alerts/expiry', { items: [{ client: first, enable: true, advance_days: 7 }] })
  await post('/api/admin/alerts/load', {
    name: 'Peak',
    clients: [first, second],
    metric: 'cpu',
    threshold: 1,
    ratio: 0.5,
    interval_min: 20,
  })
  const site = await post(root, {
    name: 'Example',
    url: label,
    agent_probe_mode: 'selected',
    agent_probe_clients: [first],
    grace_period_sec: 30,
  })
  const [probe] = await checks.tasks(first)
  await checks.report(first, [
    {
      monitor_id: probe.id,
      ok: false,
      effective_status: 'down',
      latency_ms: 10,
      effective_reason: 'timeout',
    },
  ])
  await owner.query("update website_monitors set down_since=now()-interval '45 seconds' where id=$1", [
    site.id,
  ])
  online.set(second, Date.now())
  await checks.ipChanged(first)
  await checks.tick()
  const count = (kind) => sent.filter((e) => e.action === kind).length
  assert.equal(count('offline_notify'), 0)
  assert.equal(count('expiry_notify'), 1)
  assert.equal(count('load_notify'), 2)
  assert.equal(count('website_down'), 1)
  assert.equal(count('ip_change'), 1)
  await checks.tick()
  assert.equal(count('offline_notify'), 1)
  await checks.tick()
  assert.equal(count('offline_notify'), 1)
  assert.equal(count('load_notify'), 2)
  online.set(first, Date.now())
  await checks.report(first, [
    { monitor_id: probe.id, ok: true, effective_status: 'up', latency_ms: 10, status_code: 200 },
  ])
  await checks.tick()
  await checks.tick()
  assert.equal(count('website_down'), 1)
  assert.equal(count('website_recovery'), 1)
  assert.equal(count('online_notify'), 1)
  assert.equal(count('expiry_notify'), 1)
  const rules = await get('/api/admin/alerts')
  assert.equal(rules.offline.find((rule) => rule.client === first).last_notified, null)
  assert.ok(rules.load[0].last_notified && rules.expiry[0].last_notified)
  assert.doesNotMatch(JSON.stringify(await audits()), /receiver\.example|first\.example/)
})

test('a retried sample is idempotent, cannot regress a newer result and a retarget during direct I/O rejects the reply', async (t) => {
  const started = Promise.withResolvers(),
    finish = Promise.withResolvers()
  const { checks, nodes, post, patch, get } = await fixture(t, {
    lookup: async () => [{ address: '8.8.8.8' }],
    request: async () => {
      started.resolve()
      await finish.promise
      return { status: 204 }
    },
  })
  const uuid = nodes[0].uuid
  const first = await post(root, {
    name: 'Private endpoint',
    url: 'https://status.example.org/private/decoy?key=never-show',
    agent_probe_mode: 'selected',
    agent_probe_clients: [uuid],
  })
  assert.ok(first.url.includes('never-show'))
  const read = () => get(publicSites + '/' + first.id)
  assert.equal((await read()).url, 'https://status.example.org')
  const [task] = await checks.tasks(uuid)
  const sample = { monitor_id: task.id, ok: true, effective_status: 'up', status_code: 200, latency_ms: 20 }
  const at = Date.now() - 15000
  await checks.report(uuid, [sample], at)
  await checks.report(uuid, [sample], new Date(at))
  await checks.report(uuid, [sample], Date.now() + 3600000)
  await checks.report(uuid, [sample], Date.now() - 86400000)
  await checks.report(uuid, [{ ...sample, latency_ms: 38 }], at - 3000)
  const current = await read()
  assert.equal(current.samples, 1)
  assert.equal(current.last_latency_ms, 20)
  const pending = post(root + '/' + first.id + '/check', {}, 409)
  await started.promise
  try {
    await patch(root + '/' + first.id, { url: 'https://new-target.example.org/' })
  } finally {
    finish.resolve()
  }
  await pending
  assert.equal((await read()).checks.length, 0)
  await checks.report(uuid, [sample], Date.now())
  assert.equal((await read()).status, 'pending')
})

test('failed delivery uses backoff, and editing a rule during delivery retires its prior claim', async (t) => {
  const sent = []
  let edit = false,
    call,
    client
  const fixtureData = await fixture(t, {
    testing: true,
    send: async (config, notice) => {
      sent.push(notice.action)
      if (edit)
        await call('PUT', '/api/admin/alerts/expiry', { items: [{ client, enable: false, advance_days: 7 }] })
      return edit
    },
  })
  const { owner, nodes, checks, get } = fixtureData
  call = fixtureData.call
  client = nodes[0].uuid
  await owner.query(
    "update settings set value=case key when 'notification_method' then 'webhook' else 'https://receiver.example.org' end where key in ('notification_method','webhook_url')",
  )
  await owner.query("update clients set expired_at=now()+interval '3 days' where uuid=$1", [client])
  await call('PUT', '/api/admin/alerts/expiry', { items: [{ client, enable: true, advance_days: 7 }] })
  await assert.rejects(checks.tick(), /Maintenance/)
  assert.equal(checks.status().last_error, 'alerts')
  await checks.tick()
  assert.equal(sent.length, 1)
  await owner.query(
    "update cfm_internal.notification_delivery_state set next_attempt_at=now()-interval '1 minute'",
  )
  edit = true
  await checks.tick()
  assert.equal(sent.length, 2)
  const rule = (await get('/api/admin/alerts')).expiry[0]
  assert.equal(rule.enable, false)
  assert.equal(rule.last_notified, null)
  assert.equal(checks.status().last_error, null)
  await checks.tick()
  assert.equal(sent.length, 2)
})

test('a noisy probe cannot fill history by replaying nearly identical reports or spoof a success reason', async (t) => {
  const { post, get, nodes, checks } = await fixture(t)
  const uuid = nodes[1].uuid
  const monitor = await post(root, {
    name: 'Rate',
    url: label,
    agent_probe_mode: 'selected',
    agent_probe_clients: [uuid],
  })
  const [task] = await checks.tasks(uuid)
  const report = {
    monitor_id: task.id,
    config_revision: task.config_revision,
    ok: false,
    effective_status: 'down',
    latency_ms: 1200,
    effective_reason: 'probe_success',
  }
  for (let i = 0; i < 12; i++) await checks.report(uuid, [report], Date.now() - 5000 + i)
  const state = await get(publicSites + '/' + monitor.id)
  assert.equal(state.status, 'down')
  assert.equal(state.last_effective_reason, 'network_error')
  assert.ok(state.samples >= 1 && state.samples <= 4)
})

test('automatic delegation preserves the configured global cap and deduplicates regions, even when a hidden probe ranks first', async (t) => {
  const { post, nodes, checks, owner } = await fixture(t)
  await owner.query(`update clients set region='SG' where sort_order<2`)
  await owner.query('update clients set sort_order=-1 where hidden<>0')
  await post(root, { name: 'Country', url: label, agent_probe_mode: 'country_auto', agent_probe_limit: 2 })
  assert.equal((await checks.tasks(nodes[0].uuid)).length, 1)
  for (const i of [1, 2, 9]) assert.equal((await checks.tasks(nodes[i].uuid)).length, 0)
})

test('a failed stage still allows cleanup, releases its scheduler lease, and the next run recovers', async (t) => {
  const { owner, checks, nodes } = await fixture(t, {
    testing: true,
    lookup: async () => [],
    request: async () => {
      throw Error('unexpected')
    },
  })
  await owner.query("insert into records (client,time) values ($1,now()-interval '7 days')", [nodes[0].uuid])
  await owner.query('alter table website_monitors rename to paused_for_test')
  try {
    await assert.rejects(checks.tick(), /Maintenance/)
    assert.match(checks.status().last_error, /checks/)
    assert.ok(checks.status().pruned >= 1)
  } finally {
    await owner.query('alter table paused_for_test rename to website_monitors')
  }
  assert.equal(await checks.tick(), true)
  assert.equal(checks.status().last_error, null)
})

test('the complete native service delivers a private task over HTTP, acknowledges its durable WS result and rejects late deliveries after reassignment', async (t) => {
  const { origin, post, get, patch, nodes } = await fixture(t, { complete: true })
  const node = nodes.at(-1)
  const site = await post(root, {
    name: 'Isolated site',
    url: label,
    hide_url: true,
    agent_probe_mode: 'selected',
    agent_probe_clients: [node.uuid],
  })
  const headers = { Authorization: 'Bearer ' + node.token, 'Content-Type': 'application/json' }
  const policy = async () => {
    const r = await fetch(origin + '/api/clients/policy', { headers })
    assert.equal(r.status, 200)
    return (await r.json()).website_probe_tasks
  }
  const [assignment] = await policy()
  assert.equal(assignment.url, label)
  assert.notEqual(assignment.id, site.id)
  assert.equal(assignment.config_revision, site.config_revision)
  const socket = new WebSocket(origin.replace('http:', 'ws:') + '/api/clients/report', [], {
    headers,
    origin,
    handshakeTimeout: 4000,
  })
  t.after(() => socket.terminate())
  await once(socket, 'open', { signal: AbortSignal.timeout(5000) })
  const sample = {
    cpu: 22,
    timestamp: Date.now(),
    website_probe_results: [
      { monitor_id: assignment.id, ok: true, effective_status: 'up', latency_ms: 27, status_code: 200 },
    ],
  }
  const ack = Promise.withResolvers()
  socket.on('message', (raw) => {
    const msg = JSON.parse(raw)
    if (msg.type === 'ack') ack.resolve()
  })
  socket.once('close', () => ack.reject(Error('Closed before receipt')))
  const timer = setTimeout(() => ack.reject(Error('No receipt')), 5000)
  try {
    socket.send(JSON.stringify({ type: 'report', data: sample }))
    await ack.promise
  } finally {
    clearTimeout(timer)
  }
  const view = () => get(publicSites + '/' + site.id, 200, true)
  const first = await view()
  assert.equal(first.status, 'up')
  assert.equal(first.samples, 1)
  assert.ok(!JSON.stringify(first).includes(node.uuid))
  assert.equal(first.url, null)
  const resend = async (body) => {
    const response = await fetch(origin + '/api/clients/report', {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    })
    assert.equal(response.status, 200)
    assert.equal((await response.json()).success, true)
  }
  await resend(sample)
  assert.equal((await view()).samples, 1)
  await patch(root + '/' + site.id, { agent_probe_clients: [nodes[0].uuid] })
  assert.deepEqual(await policy(), [])
  await resend({ ...sample, timestamp: Date.now() })
  assert.equal((await view()).samples, 0)
  assert.equal((await get(root + '/' + site.id + '/history')).checks.length, 1)
})

test('archived dates are relative to the receipt and the scheduler stays off', async (t) => {
  const { owner, nodes, post } = await fixture(t)
  const site = await post(root, {
    name: 'Past',
    url: label,
    agent_probe_mode: 'selected',
    agent_probe_clients: [nodes[0].uuid],
  })
  const asOf = new Date(Date.now() - 86400000)
  await owner.query(
    `insert into website_checks(monitor_id,config_revision,checked_at,ok,effective_reason,source_type,latency_ms)
   values($1,$2,$3::timestamptz - interval '30 seconds',true,'status_in_expected_range','agent',23),
         ($1,$2,$3::timestamptz + interval '5 hours',false,'timeout','worker',10000)`,
    [site.id, site.config_revision, asOf],
  )
  const pool = connect({ ...owner.options, user: 'cf_monitor_worker', password }, { readOnly: true })
  const port = await freePort(),
    origin = 'http://127.0.0.1:' + port
  let app
  t.after(async () => {
    await app?.close()
    await pool.end()
  })
  app = await serve({
    pool,
    port,
    origin,
    sandbox: true,
    jwt: secret(),
    snapshot: asOf.toISOString(),
    websitePolicy: [{ id: site.id, sha256: sha256(label) }],
  })
  const view = await fetch(origin + publicSites + '/' + site.id)
  assert.equal(view.status, 200)
  const row = await view.json()
  assert.equal(row.samples, 1)
  assert.equal(row.last_latency_ms, 23)
  assert.equal(row.status, 'up')
  assert.equal(row.fallback_check, null)
  assert.equal((await fetch(origin + root)).status, 423)
  assert.equal(await app.services.checks.tick(), false)
})

test('a full-day website trend and all log pages cover the same visible generation and tied timestamps', async (t) => {
  const { owner, get, post, patch } = await fixture(t)
  const site = await post(root, { name: 'Day', url: label, hide_url: true })
  await owner.query(
    `insert into website_checks(monitor_id,config_revision,checked_at,ok,latency_ms,source_type)
      select $1,$2,now()-((i/2)*120+10)*interval '1 second',i<>950,i,'worker'
        from generate_series(0,1439) i`,
    [site.id, site.config_revision],
  )
  await owner.query(
    `insert into website_checks(monitor_id,checked_at,ok,latency_ms) values($1,now(),false,55555)`,
    [site.id],
  )
  const path = `${publicSites}/${site.id}?hours=24&limit=48`
  const first = await get(path + '&trend=1', 200, true)
  assert.equal(first.samples, 1440)
  assert.equal(first.successes, 1439)
  assert.equal(first.checks.length, 48)
  assert(first.trend.length <= 720 && first.trend.length > 360)
  assert(Date.parse(first.as_of) - Date.parse(first.trend[0][0]) > 23.9 * 3600_000)
  assert(Date.parse(first.as_of) - Date.parse(first.trend.at(-1)[0]) < 60_000)
  assert(first.trend.some(([, latency, ok]) => !ok && latency === 950))
  assert.doesNotMatch(JSON.stringify(first), /example\.org|config_revision|source_client|agent_probe|55555/)
  const fetchPage = (cursor) => path + '&before=' + encodeURIComponent(cursor)
  const seen = first.checks.map((r) => r.latency_ms)
  await owner.query(
    `insert into website_checks(monitor_id,config_revision,checked_at,ok,latency_ms)
      values($1,$2,now(),true,45678)`,
    [site.id, site.config_revision],
  )
  let page = first
  for (let i = 0; page.next && i < 32; i++) {
    page = await get(fetchPage(page.next), 200, true)
    assert.deepEqual(Object.keys(page).sort(), ['checks', 'next'])
    seen.push(...page.checks.map((r) => r.latency_ms))
  }
  assert.equal(page.next, null)
  assert.deepEqual(
    seen.toSorted((a, b) => a - b),
    Array.from({ length: 1440 }, (_, i) => i),
  )
  await get(fetchPage('bad cursor'), 400, true)
  await get(fetchPage(first.next).replace('hours=24', 'hours=1'), 409, true)
  await patch(root + '/' + site.id, { url: 'https://other.example.org/' })
  await get(fetchPage(first.next), 409, true)
  const updated = await get(path + '&trend=1', 200, true)
  assert.equal(updated.samples, 0)
  assert.deepEqual(updated.trend, [])
  await patch(root + '/' + site.id, { hidden: true })
  await get(fetchPage(first.next), 404, true)
})

test('history cursor splits tied check times at insertion boundaries and keeps prior generations separate', async (t) => {
  const { owner, get, post, patch } = await fixture(t)
  const site = await post(root, { name: 'Old', url: label })
  await owner.query(
    `insert into website_checks(monitor_id,config_revision,checked_at,ok,latency_ms) select $1,$2,now(),true,i from generate_series(1,122)i`,
    [site.id, site.config_revision],
  )
  await patch(root + '/' + site.id, { url: 'https://current.example.org/' })
  const path = root + '/' + site.id + '/history'
  const a = await get(path)
  assert.equal(a.checks.length, 60)
  await owner.query(
    'insert into website_checks(monitor_id,checked_at,ok,latency_ms) values($1,now(),true,123)',
    [site.id],
  )
  const b = await get(path + '?before=' + a.next)
  assert.equal(b.checks.length, 60)
  const c = await get(path + '?before=' + b.next)
  assert.equal(c.checks.length, 2)
  assert.equal(c.next, null)
  assert.deepEqual(
    [...a.checks, ...b.checks, ...c.checks].map((row) => row.latency_ms),
    Array.from({ length: 122 }, (_, i) => 122 - i),
  )
  assert.equal((await get(publicSites + '/' + site.id)).samples, 0)
})

test('website task capacity counts only eligible targets and follows the displayed order', async (t) => {
  const { owner, get, patch, post, checks, nodes } = await fixture(t)
  const uuid = nodes[0].uuid
  await owner.query(
    `insert into website_monitors(name,url,sort_order,agent_probe_mode,agent_probe_clients)
     select 'Imported '||i,case when i=0 then 'http://legacy.internal' else 'https://example.org/'||i end,
       i,'selected',jsonb_build_array($1::text) from generate_series(0,19) i`,
    [uuid],
  )
  const create = (name) =>
    post(root, { name, url: label, agent_probe_mode: 'selected', agent_probe_clients: [uuid] })
  const last = await create('Last')
  const names = async () => (await checks.tasks(uuid)).map((task) => task.name)
  assert.equal((await names()).length, 20)
  assert.equal((await names()).at(-1), 'Last')
  const extra = await create('Extra')
  assert.deepEqual(extra.probe_assignment, { assigned: 0, limited: 1 })
  assert.ok(!(await names()).includes('Extra'))
  const before = (await get(root)).websites
  assert.deepEqual(before.at(-1).probe_assignment, extra.probe_assignment)
  assert.equal('probe_assignment' in (await get(publicSites + '/' + extra.id)), false)
  await post(root + '/reorder', { ids: [extra.id, ...before.slice(0, -1).map((s) => s.id)] })
  assert.equal((await names())[0], 'Extra')
  assert.ok(!(await names()).includes('Last'))
  assert.deepEqual((await get(root + '/' + last.id)).probe_assignment, { assigned: 0, limited: 1 })
  const mixed = await patch(root + '/' + last.id, { agent_probe_clients: [uuid, nodes[1].uuid] })
  assert.deepEqual(mixed.probe_assignment, { assigned: 1, limited: 1 })
  await patch(root + '/' + extra.id, { enabled: false })
  assert.deepEqual((await get(root + '/' + last.id)).probe_assignment, { assigned: 2, limited: 0 })
  assert.equal((await names()).at(-1), 'Last')
})

test('an owner can always pause an imported, no-longer-eligible target without enabling an unsafe probe', async (t) => {
  const { owner, get, patch, post, checks, nodes } = await fixture(t)
  const {
    rows: [old],
  } = await owner.query(`insert into website_monitors(name,url,agent_probe_mode)
   values('Legacy','http://legacy.internal','selected') returning id`)
  assert.equal((await get(publicSites + '/' + old.id)).url, null)
  assert.equal((await checks.tasks(nodes[0].uuid)).length, 0)
  const paused = await patch(root + '/' + old.id, { enabled: false })
  assert.equal(paused.status, 'paused')
  await patch(root + '/' + old.id, { enabled: true }, 400)
  await post(root, { name: 'New', url: 'http://legacy.internal', enabled: false }, 400)
})
