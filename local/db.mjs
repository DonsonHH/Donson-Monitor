import { websiteRpc } from './probe-policy.mjs'
import { readFile, readdir } from 'node:fs/promises'
const migrations = new URL('../supabase/migrations/', import.meta.url)
export async function initialize(pool, runtimePassword, initialOwner) {
  const sql = await pool.connect()
  try {
    await sql.query('begin')
    const {
      rows: [meta],
    } = await sql.query("select current_database() as name, to_regclass('public.clients') as existing")
    if (!/^monitor_[a-z_]+$/.test(meta.name) || meta.existing)
      throw Error('A new dedicated monitor database is required')
    if (runtimePassword) {
      if (!/^[a-f0-9]{64}$/.test(runtimePassword)) throw Error('Invalid runtime password format')
      const check =
        await sql.query(`select 1 from pg_roles where rolname in ('cf_monitor_worker','cf_monitor_app','anon','authenticated','service_role')
    union all select 1 from pg_database where not datistemplate and datname not in ('postgres',current_database())`)
      if (check.rowCount) throw Error('Use a new dedicated cluster without existing application roles')
    }
    await sql.query(`do $$ declare r text; begin
    foreach r in array array['service_role','anon','authenticated'] loop
    if to_regrole(r) is null then execute format('create role %I nologin',r); end if;
    end loop; end $$;`)
    const files = (await readdir(migrations))
      .filter((f) => /^\d+_.*\.sql$/.test(f))
      .sort((a, b) => parseInt(a) - parseInt(b))
    if (files.length !== 7) throw Error('Review schema before upgrading')
    for (const f of files) await sql.query(await readFile(new URL(f, migrations), 'utf8'))
    // The upstream revision-aware detail function now has the correct LIMIT subquery.
    await sql.query(`create schema monitor_local;
  create table monitor_local.state(singleton boolean primary key check(singleton),active boolean not null default false,
   verified boolean not null default false,last_snapshot timestamptz);
  insert into monitor_local.state(singleton) values(true);
  create table monitor_local.receipt(
    singleton boolean primary key check(singleton),
    snapshot_at timestamptz not null, archive_id text not null, manifest jsonb not null
  );
  revoke all on monitor_local.receipt from public,cf_monitor_worker,service_role,cf_monitor_app;
  grant usage on schema monitor_local to cf_monitor_worker;
  grant select on monitor_local.state to cf_monitor_worker;
  create function public.cfm_local_storage() returns jsonb language sql stable set search_path=pg_catalog as $$
    select jsonb_build_object('database_bytes',pg_database_size(current_database()),
     'version',current_setting('server_version'),'active',active,'last_snapshot',last_snapshot,
     'history_bytes',(select sum(pg_total_relation_size(c.oid)) from pg_class c
       where c.relnamespace='public'::regnamespace and c.relname in
       ('records','gpu_records','gpu_snapshots','ping_records','ping_snapshots','website_checks','audit_logs')))
    from monitor_local.state where singleton
  $$;
  revoke all on function public.cfm_local_storage() from public;
  grant execute on function public.cfm_local_storage() to cf_monitor_worker;
  grant service_role to cf_monitor_worker;
  grant cf_monitor_app to service_role;`)
    await sql.query(await readFile(new URL('./002_local.sql',import.meta.url),'utf8'))
    if (runtimePassword) await sql.query("alter role cf_monitor_worker password '" + runtimePassword + "'")
    if (initialOwner) {
      if (!runtimePassword || !initialOwner.hash || !initialOwner.username || !initialOwner.id)
        throw Error('Incomplete owner')
      const inserted = await sql.query(
        `insert into public.users(uuid,username,passwd) select $1,$2,$3
         where not exists (select 1 from public.users) and not exists (select 1 from public.clients)`,
        [initialOwner.id, initialOwner.username, initialOwner.hash],
      )
      if (inserted.rowCount !== 1) throw Error('A fresh database is required')
      await sql.query('update monitor_local.state set active=true,verified=true where singleton')
    }
    await sql.query('commit')
  } catch (e) {
    await sql.query('rollback')
    throw e
  } finally {
    sql.release()
  }
}
export async function rpcFor(pool, websitePolicy = []) {
  const { rows } = await pool.query(`select proname,proargnames,oidvectortypes(proargtypes) as types
 from pg_proc where pronamespace='public'::regnamespace and proname ~ '^cfm_[a-z0-9_]+$'`)
  const functions = new Map()
  for (const { proname, proargnames, types } of rows) {
    const args = new Map((proargnames || []).map((n, i) => [n, types.split(', ')[i]]))
    if (functions.has(proname)) throw Error('Ambiguous RPC ' + proname)
    functions.set(proname, args)
  }
  if (!functions.has('cfm_public_settings')) throw Error('Missing local schema')
  return websiteRpc(pool, websitePolicy, async function rpc(db, name, body) {
    const fields = functions.get(name)
    if (!fields || !body || Array.isArray(body) || typeof body !== 'object') throw Error('Invalid RPC')
    const keys = Object.keys(body)
    if (keys.some((k) => !fields.has(k) || !/^\w+$/.test(k))) throw Error('Unknown arguments for ' + name)
    const values = keys.map((k) =>
      body[k] != null && ['json', 'jsonb'].includes(fields.get(k)) ? JSON.stringify(body[k]) : body[k],
    )
    const args = keys.map((k, i) => '"' + k + '" => $' + (i + 1)).join(',')
    const call = 'public.' + name + '(' + args + ')'
    const query = name === 'cfm_agent_website_probe_tasks'
      ? `select coalesce(jsonb_agg(task || jsonb_build_object('probe_task_id', r.wire_id) order by pos),'[]'::jsonb) as result
           from jsonb_array_elements(${call}) with ordinality as t(task,pos)
           join monitor_local.probe_routes r on r.monitor_id=(task->>'id')::bigint and r.revision=(task->>'config_revision')::uuid`
      : `select ${call} as result`
    return (await db.query(query, values)).rows[0].result
  })
}
