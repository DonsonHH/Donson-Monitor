import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { scratch } from '../scratch.mjs'
import { initialize } from '../db.mjs'
import { seed } from '../fixtures.mjs'
import { capture, restore, watermark, captureWindow, verifyStage } from '../archive.mjs'

test('final transfer rejects late edits, advancing sequences and wrong archives before promotion', async (t) => {
  const ctx = await scratch()
  t.after(() => ctx.close())
  const source = await ctx.create('monitor_source')
  const target = await ctx.create('monitor_target')
  for (const db of [source, target]) await initialize(db)
  const { nodes } = await seed(source)
  const key = randomBytes(32)
  const path = (part) => join(ctx.dir, part + '.signal')
  await capture(source, path('base'), key)
  await restore(target, path('base'), key)
  const a = await watermark(source)
  assert.equal(Object.keys(a.rows).length, 18)
  assert.equal(a.mfa, 0)
  assert.ok(a.latest.records)
  await source.query("update clients set name='test change' where uuid=$1", [nodes[0].uuid])
  const b = await watermark(source)
  assert.deepEqual(a.rows, b.rows)
  assert.notEqual(a.fingerprint, b.fingerprint)
  await assert.rejects(captureWindow(source, path('wrong'), key, a), /drift/)
  await source.query("select nextval('records_id_seq')")
  const c = await watermark(source)
  assert.notEqual(c.fingerprint, b.fingerprint)
  const proof = await captureWindow(source, path('window'), key, c)
  assert.match(proof.snapshot, /\.\d{6}Z$/)
  assert.match(proof.receipt, /^[a-f0-9]{32}$/)
  const wrong = { ...proof, receipt: '0'.repeat(32) }
  await assert.rejects(restore(target, path('window'), key, wrong), /receipt/)
  await assert.rejects(
    restore(target, path('window'), key, { ...proof, snapshot: '2020-01-01T00:00:00.000000Z' }),
    /approved time/,
  )
  await assert.rejects(
    restore(target, path('window'), key, { ...proof, rows: { ...proof.rows, clients: 0 } }),
    /row counts/,
  )
  assert.equal(
    (await target.query("select count(*) as n from clients where name='test change'")).rows[0].n,
    '0',
  )
  await restore(target, path('window'), key, proof)
  const client = await target.connect()
  try {
    const verified = await verifyStage(client)
    assert.equal(verified.receipt, proof.receipt)
    assert.equal(verified.snapshot, proof.snapshot)
    await client.query('commit')
  } finally {
    client.release()
  }
  await source.query('update clients set hidden=case when hidden=1 then 0 else 1 end where uuid=$1', [
    nodes[0].uuid,
  ])
  const d = await watermark(source)
  const different = await captureWindow(source, path('changed'), key, d)
  await assert.rejects(restore(target, path('changed'), key, different), /identity/)
  assert.equal(
    (await target.query('select archive_id from monitor_local.receipt')).rows[0].archive_id,
    proof.receipt,
  )
  await source.query(
    "update users set totp_secret_enc='fixture-only',totp_enabled_at=now(), recovery_code_hashes='[\"remaining\"]'::jsonb",
  )
  const e = await watermark(source)
  assert.equal(e.mfa, 1)
  await assert.rejects(captureWindow(source, path('mfa'), key, e), /MFA/)
})
