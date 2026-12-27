import { test } from 'node:test'
import assert from 'node:assert/strict'
import { scratch } from '../scratch.mjs'
import { initialize, rpcFor } from '../db.mjs'

test('an isolated PostgreSQL cluster runs the original functions and keeps settings', async (t) => {
  const cluster = await scratch()
  t.after(() => cluster.close())
  const db = await cluster.create('monitor_test')
  await initialize(db)
  const rpc = await rpcFor(db)
  await rpc('cfm_set_settings', { input_settings: { site_name: 'Signal' } })
  assert.equal((await rpc('cfm_public_settings', {})).site_name, 'Signal')
  await assert.rejects(rpc('pg_read_file', {}))
  await assert.rejects(rpc('cfm_public_settings', { unexpected: true }))
})
