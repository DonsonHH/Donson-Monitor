import { test } from 'node:test'
import assert from 'node:assert/strict'
import { scratch } from '../scratch.mjs'
import { initialize } from '../db.mjs'
import { seed } from '../fixtures.mjs'
import { capture, restore, inventory } from '../archive.mjs'
import { join } from 'node:path'
import { readFile, writeFile } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'

test('private snapshot restores complete identities, late rows, updates and deletes atomically', async (t) => {
  const cluster = await scratch()
  t.after(() => cluster.close())
  const source = await cluster.create('monitor_legacy'),
    target = await cluster.create('monitor_stage')
  await initialize(source)
  await initialize(target)
  const { nodes } = await seed(source)
  await source.query(
    "insert into records(client,time,net_total_up) values($1,'2026-01-01T00:00:00.123456Z',9007199254740993)",
    [nodes[0].uuid],
  )
  await source.query(`
    insert into login_rate_limits(bucket,failures,first_failed_at,last_failed_at,locked_until)
    values('lab',4,now()-interval '5 minutes',now(),now()+interval '30 seconds');
    insert into themes(short,name,style_path,manifest_json,config_json)
    values ('lab','演练 / 欧洲','screen.css','{"name":"演练"}','{"dark":true}');
    insert into theme_assets(theme_short,path,content_type,content_base64,size_bytes)
    values ('lab','screen.css','text/css','Ynt9',3),('lab','alt.css','text/css','YXt9',3);
    insert into ping_tasks(name,clients,target)
    select 'Lab',jsonb_build_array(uuid),'probe.example.org' from clients where sort_order=0;
    insert into ping_records(client,task_id,time,value)
    select uuid,1,now(),-1 from clients where sort_order=0;
    insert into ping_snapshots(client,time,values_json)
    select uuid,now(),'[{"task_id":1,"value":-1}]'::jsonb from clients where sort_order=0;
    insert into website_monitors(name,url,status,hide_url,agent_probe_mode,agent_probe_clients)
    select 'Lab','https://site.example.org','up',true,'selected',jsonb_build_array(uuid)
    from clients where hidden=1;
    insert into website_checks(monitor_id,checked_at,ok,effective_status,source_type,source_client,latency_ms)
    select 1,now(),true,'up','agent',uuid,17 from clients where hidden=1;
    insert into offline_notifications(client,enable,last_notified) select uuid,1,now() from clients where hidden=1;
    insert into expiry_notifications(client,enable,last_notified) select uuid,1,now() from clients where hidden=1;
    insert into load_notifications(name,clients,threshold,last_notified)
    select '测试',jsonb_build_array(uuid),88.25,now() from clients where hidden=1;
    insert into gpu_records(client,time,device_name,mem_total,utilization)
    select uuid,now(),'Test GPU',34359738368,28.75 from clients where hidden=1;
    insert into gpu_snapshots(client,time,devices_json)
    select uuid,now(),'[{"device_index":0,"name":"Test GPU","mem_total":34359738368}]'::jsonb
    from clients where hidden=1;
    insert into audit_logs("user",action,detail) values ('preview','edit','测试行' || chr(10) || 'second line');
    insert into cfm_internal.notification_delivery_state(key,event_id,status,attempts,next_attempt_at,updated_at)
    values('website:1','test-recovery','failed',1,now(),now());
    select setval('audit_logs_id_seq', 105, true);
  `)
  const key = randomBytes(32)
  const first = join(cluster.dir, 'first.bin'),
    delta = join(cluster.dir, 'delta.bin'),
    bad = join(cluster.dir, 'bad.bin')
  const before = await inventory(source)
  assert.equal(before.tables.records.rows, '2881')
  assert.equal(before.mfa, 0)
  assert.equal(before.outside_scope, 0)
  const report = await capture(source, first, key)
  await assert.rejects(capture(source, first, key))
  await assert.rejects(restore(target, first, randomBytes(32)))
  assert.equal(report.clients.rows, 10)
  assert.equal(report.records.rows, 2881)
  assert.equal(Object.keys(report).length, 20)
  for (const [table, entry] of Object.entries(report)) assert.ok(entry.rows > 0, table)
  t.diagnostic('Nonempty tables: ' + Object.keys(report).length)
  assert.ok(!(await readFile(first)).includes('internal-only-note'))
  assert.deepEqual((await restore(target, first, key)).totals, report)
  const {
    rows: [legacy],
  } = await target.query(`select
    (select count(*) from theme_assets where theme_short='lab') as assets,
    (select extract(microseconds from time)::int from records where net_total_up=9007199254740993) as micros,
    (select count(*) from website_checks w join clients c on c.uuid=w.source_client and c.hidden=1) as probes,
    (select devices_json->0->>'mem_total' from gpu_snapshots) as gpu,
    (select failures from login_rate_limits where bucket='lab') as failures`)
  assert.deepEqual(legacy, { assets: '2', micros: 123456, probes: '1', gpu: '34359738368', failures: 4 })
  await source.query(
    "delete from records where id=1;update clients set name='renamed' where sort_order=1",
  )
  await source.query("insert into records(client,time,cpu) values($1,'2025-01-01',13.4)", [
    nodes[0].uuid,
  ])
  const latest = await capture(source, delta, key)
  const bytes = await readFile(delta)
  bytes[bytes.length - 1] ^= 1
  await writeFile(bad, bytes)
  await assert.rejects(restore(target, bad, key))
  const value = async () =>
    (await target.query('select name from clients where sort_order=1')).rows[0].name
  assert.notEqual(await value(), 'renamed')
  const applied = await restore(target, delta, key)
  assert.deepEqual(applied.totals, latest)
  assert.equal(applied.changed, 3)
  assert.equal(await value(), 'renamed')
  assert.equal((await restore(target, delta, key)).changed, 0)
  const fresh = await target.query('insert into records(client,time) values($1,now()) returning id', [
    nodes[0].uuid,
  ])
  assert.equal(fresh.rows[0].id, '2883')
  const nextAudit = await target.query("insert into audit_logs(action) values('test') returning id")
  assert.equal(nextAudit.rows[0].id, '106')
  await assert.rejects(restore(target, first, key))
  assert.equal(
    (await target.query('select max(net_total_up) as n from records')).rows[0].n,
    '9007199254740993',
  )
})
