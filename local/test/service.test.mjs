import { test } from 'node:test'
import assert from 'node:assert/strict'
import { scratch, freePort } from '../scratch.mjs'
import { operate } from '../operations.mjs'
import { start } from '../server.mjs'
import { seed } from '../fixtures.mjs'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { request } from 'node:http'
import { mfaModule } from '../config.mjs'
const random = () => randomBytes(32).toString('hex')
test('release uses the restricted role, verifies MFA, disallows import after promotion and enforces the canonical origin', async (t) => {
  const cluster = await scratch()
  const original = await scratch()
  let live
  t.after(async () => {
    await live?.close()
    await cluster.close()
    await original.close()
  })
  const source = await original.create('monitor_origin')
  const target = await cluster.create('monitor_release')
  function settings(db) {
    const { host, port, user, password, database } = db.options
    return { host, port, user, password, database }
  }
  const c = {
    jwt: random(),
    target: settings(target),
    archiveKey: random(),
    runtimePassword: random(),
    dedicated: true,
  }
  const old = { ...c, target: settings(source) }
  await operate(old, 'init')
  await operate(c, 'init')
  await assert.rejects(operate(c, 'init'))
  const { password } = await seed(source)
  const { encryptTotpSecret, generateRecoveryCodes } = await mfaModule()
  const {
    rows: [{ uuid }],
  } = await source.query('select uuid from users')
  const recovery = await generateRecoveryCodes({ JWT_SECRET: c.jwt })
  await source.query('update users set totp_secret_enc=$1,totp_enabled_at=now(),recovery_code_hashes=$2', [
    await encryptTotpSecret('JBSWY3DPEHPK3PXP', uuid, { JWT_SECRET: c.jwt }),
    JSON.stringify(recovery.hashes),
  ])
  const archive = join(cluster.dir, 'migration.signal')
  await operate(old, 'backup', archive)
  await operate(c, 'restore', archive)
  await assert.rejects(operate({ ...c, jwt: random() }, 'verify'))
  const counts = await operate(c, 'verify')
  assert.equal(counts.users, 1)
  assert.equal(counts.verifiedTables, 20)
  assert.match(counts.snapshot, /\.\d{6}Z$/)
  assert.ok(counts.receipt)
  await assert.rejects(
    operate({ ...c, approvedSnapshot: counts.snapshot }, 'activate'),
    /Snapshot not approved/,
  )
  const port = await freePort(),
    adminPort = await freePort(),
    origin = 'https://monitor.example.org',
    desk = `http://monitor.localhost:${adminPort}`
  const runtime = {
    adminPort,
    origin,
    port,
    jwt: c.jwt,
    dir: join(cluster.dir, 'app'),
    target: { ...c.target, user: 'cf_monitor_worker', password: c.runtimePassword },
  }
  await assert.rejects(start(runtime))
  await assert.rejects(operate(c, 'activate'))
  const accepted = { ...c, approvedSnapshot: counts.snapshot, approvedReceipt: counts.receipt }
  await target.query("update clients set name='unreviewed' where sort_order=0")
  await assert.rejects(operate(c, 'verify'), /row verification clients/)
  await assert.rejects(operate(accepted, 'activate'), /row verification clients/)
  await assert.rejects(start(runtime))
  await target.query("update clients set name='SGP-01' where sort_order=0")
  await target.query("select nextval('records_id_seq')")
  await assert.rejects(operate(accepted, 'activate'), /sequence verification records/)
  await target.query('alter sequence records_id_seq restart with 2881')
  await assert.rejects(
    operate({ ...accepted, approvedReceipt: random() }, 'activate'),
    /Snapshot not approved/,
  )
  const get = (path, body, host = 'monitor.example.org', consoleAccess = false) =>
    new Promise((ok, no) => {
      const r = request(
        {
          port: consoleAccess ? adminPort : port,
          hostname: '127.0.0.1',
          path,
          method: body ? 'POST' : 'GET',
          headers: {
            Host: host,
            Origin: consoleAccess ? desk : origin,
            'Content-Type': 'application/json',
            'CF-Connecting-IP': '192.0.2.11',
          },
        },
        (res) => {
          let data = ''
          res.on('data', (d) => (data += d))
          res.on('end', () => ok({ status: res.statusCode, data, cookie: res.headers['set-cookie'] }))
        },
      )
      r.on('error', no).end(body ? JSON.stringify(body) : undefined)
    })
  const local = (path, body) => get(path, body, new URL(desk).host, true)
  // An approved loopback candidate may read an inactive, matching snapshot. It must not promote it.
  const candidate = { ...runtime, mode: 'candidate', snapshot: counts.snapshot, schedule: false }
  await assert.rejects(start({ ...candidate, schedule: true }))
  await assert.rejects(start({ ...candidate, snapshot: '2020-01-01T00:00:00.000000Z' }))
  live = await start(candidate)
  const candidateBoot = await get('/api/public/bootstrap?include_hidden=1')
  assert.equal(candidateBoot.status, 200)
  const restricted = JSON.parse(candidateBoot.data)
  assert.equal(restricted.clients.length, 9)
  assert.equal(restricted.snapshot, counts.snapshot)
  assert.ok(
    restricted.clients.every((node) => node.status === 'unknown' && node.latest?.time && !node.remark),
  )
  assert.equal((await get('/api/clients/report', { cpu: 45 })).status, 423)
  assert.equal((await get('/api/login', { username: 'preview', password })).status, 423)
  assert.equal((await get('/api/admin/overview')).status, 423)
  assert.equal((await get('/api/preview')).status, 404)
  await live.close()
  live = undefined
  assert.equal((await operate(c, 'verify')).active, false)
  await operate(accepted, 'activate')
  await assert.rejects(operate(c, 'restore', archive))
  await assert.rejects(start(candidate))
  await target.query('alter role cf_monitor_worker set default_transaction_read_only=on')
  await assert.rejects(
    start(runtime).then((app) => app.close()),
    /writable/,
  )
  await target.query('alter role cf_monitor_worker reset default_transaction_read_only')
  live = await start(runtime)
  await assert.rejects(
    start({ ...runtime, port: await freePort() }).then((duplicate) => duplicate.close()),
    /already in use/,
  )
  for (const path of [
    '/api/admin/cron/run',
    '/api/admin/maintenance/cleanup',
    '/api/admin/test/sendMessage',
  ]) {
    assert.equal((await get(path, {})).status, 404, path)
  }
  assert.equal((await get('/api/admin/websites/1/check', {})).status, 404)
  assert.equal((await local('/api/admin/websites/1/check', {})).status, 401)
  assert.equal((await get('/api/preview')).status, 404)
  assert.equal((await get('/api/setup/database/init', {})).status, 404)
  assert.equal((await get('/__tick', {})).status, 404)
  assert.equal((await get('/api/public/bootstrap', null, 'evil.invalid')).status, 404)
  const b = await get('/api/public/bootstrap')
  assert.equal(b.status, 200)
  assert.equal(JSON.parse(b.data).clients.length, 9)
  const auth = await local('/api/login', { username: 'preview', password })
  assert.equal(auth.status, 200)
  const challenge = JSON.parse(auth.data).challenge
  assert.ok(challenge)
  const mfa = await local('/api/login/mfa', {
    challenge,
    method: 'recovery_code',
    code: recovery.codes[0],
  })
  assert.equal(mfa.status, 200)
  assert.ok(mfa.cookie.some((v) => v.includes('Secure') && v.includes('HttpOnly')))
  await live.close()
  live = undefined
  // A rollback must preserve data produced *after* promotion, including consumed recovery codes.
  const finalArchive = join(cluster.dir, 'after.signal')
  await operate(c, 'backup', finalArchive)
  const rollback = await scratch()
  t.after(() => rollback.close())
  const isolated = await rollback.create('monitor_after')
  const rollbackConfig = { ...c, target: settings(isolated), runtimePassword: random() }
  await operate(rollbackConfig, 'init')
  await operate(rollbackConfig, 'restore', finalArchive)
  const recovered = await operate(rollbackConfig, 'verify')
  assert.notEqual(recovered.receipt, counts.receipt)
  assert.equal(recovered.active, false)
  const used = await isolated.query('select jsonb_array_length(recovery_code_hashes) as remaining from users')
  assert.equal(used.rows[0].remaining, recovery.codes.length - 1)
  assert.ok((await isolated.query("select 1 from audit_logs where action='login'")).rowCount > 0)
  await assert.rejects(
    operate(
      { ...rollbackConfig, approvedSnapshot: recovered.snapshot, approvedReceipt: counts.receipt },
      'activate',
    ),
  )
  // An owner can remove the last node. A restart must still allow them to add another one.
  await target.query('truncate public.clients cascade')
  live = await start(runtime)
  assert.deepEqual(JSON.parse((await get('/api/public/bootstrap')).data).clients, [])
  await live.close()
  live = undefined
  await target.query('delete from users')
  await assert.rejects(start(runtime), /Missing owners/)
  t.diagnostic(
    'Rechecked 20 digests, blocked changed rows and advanced sequences, restored post-login backup into a separate cluster.',
  )
})
