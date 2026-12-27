// Offline maintenance for a dedicated, previously verified 2.0.1 local installation.
// The prior RPC functions stay in a restricted schema. No application table is replaced.
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {config,connect} from './config.mjs'

const business = 'clients users login_rate_limits settings themes theme_assets ping_tasks website_monitors offline_notifications expiry_notifications load_notifications records gpu_records gpu_snapshots ping_records ping_snapshots website_checks audit_logs'.split(' ')
const fields={clients:['traffic_reset_day'],login_rate_limits:['failure_revision'],ping_snapshots:['batch_hash'],website_monitors:['config_revision'],website_checks:['config_revision']}
const requireState=(ok,reason)=>{if(!ok)throw Error(reason)}
async function fingerprint(db,added){
  const result={}
  for (const table of business) {
    const meta=await db.query(`select count(*)::int as n,encode(sha256(convert_to(coalesce(string_agg(d,'' order by d collate "C"),''),'UTF8')),'hex') as digest
    from (select encode(sha256(convert_to((to_jsonb(x)-$1::text[])::text,'UTF8')),'hex') as d from public.${table} x
    ${table==='settings'? 'where exists(select 1 from preserved_settings s where s.key=x.key)':''}) z`,[added[table]??[]])
    result[table]=meta.rows[0]
  }
  const {rows}=await db.query(`select tablename, pg_get_serial_sequence('public.'||tablename,'id') as seq from pg_tables t where schemaname='public' and exists(select 1 from information_schema.columns c where c.table_schema='public' and c.table_name=t.tablename and c.column_name='id' and is_identity='YES') order by tablename`)
  for(const {tablename,seq} of rows){
    requireState(business.includes(tablename)&&seq==='public.'+tablename+'_id_seq','Unexpected sequence')
    const q=await db.query(`select last_value::text,is_called from ${seq}`);result[tablename].sequence=q.rows[0]
  }
  return result
}
async function moveApi(db,from,to){
  if(!['public','monitor_api_201','monitor_api_203'].includes(from)||!['public','monitor_api_201','monitor_api_203'].includes(to))throw Error('Unexpected schema')
  const {rows}=await db.query(`select proname,oidvectortypes(proargtypes) as args from pg_proc where pronamespace=$1::regnamespace
    and prokind='f' and proname ~ '^cfm_[a-z0-9_]+$' and proname <> 'cfm_local_storage' order by proname`,[from])
  requireState(rows.length>65,'Incomplete source API')
  for(const row of rows){
    if(!/^[a-z0-9, \[\]]*$/.test(row.args))throw Error('Unexpected procedure type')
    await db.query(`alter function ${from}.${row.proname}(${row.args}) set schema ${to}`)
  }
  return rows.length
}
export async function upgrade(pool,{action='check',expectedSnapshot,allowIsolated=false}={}){
  if(!['check','apply','rollback','resume'].includes(action))throw Error('Unknown action')
  const db=await pool.connect()
  try{
    await db.query(`begin;set local lock_timeout='4s';set local statement_timeout='45s';set local timezone='UTC';set local row_security=off;set local search_path=pg_catalog,public`)
    const {rows:[state]}=await db.query(`select active,verified,current_database() as name, to_char(last_snapshot at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as snapshot,
      to_regnamespace('monitor_api_201') is not null as saved,
      to_regprocedure('public.cfm_backup_configuration_snapshot()') is not null as upgraded,
      not exists(select 1 from pg_tables where schemaname='public' and not (tablename=any($1))) as dedicated,
      (select count(*)::int from pg_stat_activity where datname=current_database() and pid<>pg_backend_pid() and backend_type='client backend' and state<>'idle') as writers
      from monitor_local.state where singleton for update`,[business])
    requireState(state?.verified&&state.dedicated&&/^monitor_[a-z_]+$/.test(state.name),'Unsupported database')
    requireState(state.active || allowIsolated,'Inactive installation')
    if(expectedSnapshot!==undefined)requireState(state.snapshot===expectedSnapshot,'Snapshot changed')
    if(action!=='check')requireState(!state.writers,'Stop active clients before upgrading')
    await db.query('lock table '+business.map(t=>'public.'+t).join(',')+' in share row exclusive mode')
    await db.query('create temporary table preserved_settings on commit drop as select key,value from public.settings')
    const {rows:columns}=await db.query("select table_name,column_name from information_schema.columns where table_schema='public'")
    const added=Object.fromEntries(Object.entries(fields).map(([table,names])=>[table,names.filter(name=>!columns.some(c=>c.table_name===table&&c.column_name===name))]))
    const before=await fingerprint(db,added)
    let oldFunctions,newFunctions
    if(action==='rollback'||action==='resume'){
      requireState(state.saved && state.upgraded===(action==='rollback'),'Wrong direction')
      const [save,restore]=action==='rollback'?['monitor_api_203','monitor_api_201']:['monitor_api_201','monitor_api_203']
      oldFunctions=await moveApi(db,'public',save)
      newFunctions=await moveApi(db,restore,'public')
    }else{
      requireState(!state.upgraded&&!state.saved,'Already upgraded')
      await db.query(`create schema monitor_api_201;create schema monitor_api_203;
        revoke all on schema monitor_api_201, monitor_api_203 from public,anon,authenticated,service_role,cf_monitor_app,cf_monitor_worker;
        alter table public.login_rate_limits add column if not exists failure_revision uuid not null default gen_random_uuid();
        alter table public.ping_snapshots add column if not exists batch_hash text;
        create unique index if not exists idx_ping_snapshots_delivery on public.ping_snapshots(client,time,batch_hash) where batch_hash is not null;
        alter table public.offline_notifications alter column grace_period set default 360;`)
      oldFunctions=await moveApi(db,'public','monitor_api_201')
      await db.query(await readFile(new URL('../supabase/migrations/4_rpc_api.sql',import.meta.url),'utf8'))
      await db.query(`insert into public.settings(key,value) values ('record_high_watermark_bytes','419430400') on conflict do nothing;
        insert into public.settings(key,value) select key,value from preserved_settings
        on conflict(key) do update set value=excluded.value where public.settings.value is distinct from excluded.value;`)
      await db.query(await readFile(new URL('./002_local.sql',import.meta.url),'utf8'))
      const {rows:[current]}=await db.query(`select count(*)::int as total from pg_proc where pronamespace='public'::regnamespace and proname ~ '^cfm_' and proname<>'cfm_local_storage'`)
      newFunctions=current.total
    }
    const after=await fingerprint(db,added)
    for(const name of business)requireState(JSON.stringify(before[name])===JSON.stringify(after[name]),'Data changed in '+name)
    const {rows:[health]}=await db.query(`select to_regprocedure('public.cfm_backup_configuration_snapshot()') is not null as upgraded,
      not exists(select 1 from pg_proc where pronamespace='public'::regnamespace and proname ~ '^cfm_' group by proname having count(*)>1) as unique,
      not has_schema_privilege('cf_monitor_worker','monitor_api_201','usage') and not has_schema_privilege('cf_monitor_worker','monitor_api_203','usage') as restricted,
      not exists(select 1 from public.website_monitors m where not exists(select 1 from monitor_local.probe_routes r where r.monitor_id=m.id and r.revision=m.config_revision)) as routes,
      (select bool_and(has_sequence_privilege('cf_monitor_worker',s,'update')) from unnest(array['public.website_monitors_id_seq','public.ping_tasks_id_seq','public.load_notifications_id_seq']) s) as recovery`)
    requireState(health.recovery&&health.restricted&&health.unique&&health.routes&&health.upgraded===(action!=='rollback'),'Incomplete API switch')
    await db.query(`set local row_security=on; set local role cf_monitor_worker;select public.cfm_public_settings();select public.cfm_public_websites(24,120,false);select public.cfm_local_storage();reset role`)
    if(action!=='rollback') await db.query(`set local row_security=on; set local role cf_monitor_worker;select public.cfm_backup_configuration_snapshot();select public.cfm_history_storage_bytes();select count(*) from cfm_internal.notification_delivery_state;reset role`)
    const summary={action,oldFunctions,newFunctions,protectedTables:business.length,unchanged:true,checkedRows:Object.values(before).reduce((sum,v)=>sum+v.n,0),committed:action!=='check'}
    await db.query(action==='check'?'rollback':'commit')
    return summary
  }catch(err){await db.query('rollback');throw err}finally{db.release()}
}
if(import.meta.main){
  try{
    const conf=await config();assert.equal(conf.dedicated,true);const pool=connect(conf.target)
    try{console.log(JSON.stringify(await upgrade(pool,{action:process.argv[2]??'check'})))}finally{await pool.end()}
  }catch(err){console.error('Upgrade cancelled',err.code||err.name);process.exitCode=1}
}

