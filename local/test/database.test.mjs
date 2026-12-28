import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { initialize } from '../db.mjs'
import { scratch } from '../scratch.mjs'
import { connect } from '../config.mjs'

test('new installs grant the runtime only monitoring data and bounded delivery operations', async (t) => {
  const sandbox = await scratch()
  t.after(() => sandbox.close())
  const owner = await sandbox.create('monitor_acl')
  const password = randomBytes(32).toString('hex')
  await initialize(owner, password)
  const { host, port, database } = owner.options
  const app = connect({ host, port, database, user: 'cf_monitor_worker', password })
  try {
    const row = (
      await app.query(
        `select count(*)::int as functions from pg_proc where pronamespace='public'::regnamespace and proname like 'cfm_%'`,
      )
    ).rows[0]
    assert.ok(row.functions <= 3, 'no generated gateway procedures on a fresh install')
    assert.equal((await app.query('select active from monitor_local.state')).rows[0].active, false)
    for (const query of [
      'select * from monitor_local.receipt',
      'update monitor_local.state set active=true',
      'delete from monitor_local.probe_routes',
      'create table public.noop(id text)',
      'select * from themes',
    ])
      await assert.rejects(app.query(query), { code: '42501' })
    await app.query(`insert into website_monitors (name,url) values ('Test','https://example.org')`)
    const first = await app.query('select wire_id from monitor_local.probe_routes')
    assert.equal(first.rowCount, 1)
    await app.query(`update website_monitors set url='https://example.net'`)
    assert.equal((await app.query('select * from monitor_local.probe_routes')).rowCount, 2)
    await app.query('delete from website_monitors')
    assert.equal((await app.query('select * from monitor_local.probe_routes')).rowCount, 2)
    await assert.rejects(initialize(owner, password))
  } finally {
    await app.end()
  }
})
