// Only data crosses this boundary. No DDL, functions, grants or SQL from an archive are executed.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { open } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { createReadStream } from 'node:fs'
import { gzipSync, gunzipSync } from 'node:zlib'
import { isDeepStrictEqual } from 'node:util'
const tables =
  'clients users login_rate_limits settings themes theme_assets ping_tasks website_monitors offline_notifications expiry_notifications load_notifications records gpu_records gpu_snapshots ping_records ping_snapshots website_checks audit_logs notification_delivery_state probe_routes'.split(
    ' ',
  )
const relation = (table) => {
  if (table === 'notification_delivery_state') return 'cfm_internal.notification_delivery_state'
  if (table === 'probe_routes') return 'monitor_local.probe_routes'
  return 'public.' + table
}
const quote = (s) => '"' + s.replaceAll('"', '""') + '"'
function check(ok, what) {
  if (!ok) throw Error('Snapshot rejected: ' + what)
}
async function describe(sql, table) {
  const { rows } = await sql.query(
    `select a.attname as name,format_type(a.atttypid,a.atttypmod) as type,
 a.attidentity as identity, a.attnum=any(i.indkey) as pk
 from pg_attribute a join pg_index i on i.indrelid=a.attrelid and i.indisprimary
 where a.attnum>0 and not a.attisdropped and a.attrelid=$1::regclass order by a.attname collate "C"`,
    [relation(table)],
  )
  check(rows.length && rows.some((r) => r.pk), 'schema ' + table)
  return rows
}
async function scan(sql, table, shape, emit) {
  const keys = shape
    .filter((c) => c.pk)
    .map((c) => quote(c.name) + (['text', 'character varying'].includes(c.type) ? ' collate "C"' : ''))
  const digest = createHash('sha256')
  await sql.query(
    'declare snapshot_cursor no scroll cursor for select to_jsonb(t)::text as line from ' +
      relation(table) +
      ' as t order by ' +
      keys.join(','),
  )
  let rows = 0
  while (true) {
    const chunk = await sql.query(
      table === 'theme_assets' ? 'fetch 12 from snapshot_cursor' : 'fetch 1200 from snapshot_cursor',
    )
    if (!chunk.rowCount) break
    const lines = chunk.rows.map((r) => r.line)
    for (const s of lines) digest.update(s).update('\n')
    rows += lines.length
    if (emit) await emit('[' + lines.join(',') + ']')
  }
  await sql.query('close snapshot_cursor')
  return { rows, sha256: digest.digest('hex') }
}
async function begin(sql, readOnly) {
  await sql.query(readOnly ? 'begin isolation level repeatable read read only' : 'begin')
  await sql.query(
    "set local timezone='UTC'; set local datestyle='ISO, YMD'; set local extra_float_digits=3; set local row_security=off; set local search_path=pg_catalog,public; set local lock_timeout='5s'",
  )
}
// One repeatable-read observation. Digests are for private comparison only, never for the public API.
const timeColumns = {
  clients: 'token_last_used_at',
  records: 'time',
  gpu_records: 'time',
  gpu_snapshots: 'time',
  ping_records: 'time',
  ping_snapshots: 'time',
  website_checks: 'checked_at',
  audit_logs: 'time',
  users: 'updated_at',
}
const isoTime = (column) => 'to_char(' + column + ' at time zone \'UTC\',\'YYYY-MM-DD"T"HH24:MI:SS.US"Z"\')'
const sha = (v) => createHash('sha256').update(JSON.stringify(v)).digest('hex')
async function currentMark(db) {
  const {
    rows: [info],
  } = await db.query(
    `select ${isoTime('transaction_timestamp()')} as at,
  (select count(*)::int from public.users where totp_secret_enc is not null or totp_enabled_at is not null or jsonb_array_length(coalesce(recovery_code_hashes,'[]'::jsonb))>0) as mfa,
  (select count(*)::int from pg_tables where schemaname='public' and not(tablename=any($1))) as extra,
  (select array_agg(c.relname::text order by c.relname) from pg_attribute a join pg_class c on c.oid=a.attrelid join pg_namespace n on n.oid=c.relnamespace
   where n.nspname='public' and c.relname=any($1) and a.attidentity<>'' and not a.attisdropped) as sequences,
  (select count(*)::int from public.clients where nullif(token,'') is null and nullif(token_hash,'') is null) as missing,
  (select count(*)::int from public.website_monitors where enabled is true) as enabled_sites,
  (select count(*)::int from public.clients where hidden<>0) as hidden,
  (select coalesce(max(case when key in ('record_persist_interval_sec','ping_record_persist_interval_sec') and value ~ '^[0-9]+$' then value::int end),0) from public.settings) as persist_seconds`,
    [tables],
  )
  check(!info.extra && !info.missing, 'source scope')
  const sql = tables
    .map((table) => {
      const sequence = info.sequences?.includes(table)
        ? "(select last_value::text||':'||is_called::text from public." + table + '_id_seq)'
        : 'null::text'
      const latest = timeColumns[table] ? isoTime('max(' + quote(timeColumns[table]) + ')') : 'null::text'
      return `select '${table}' as name,count(*)::bigint::text as n, ${latest} as latest, ${sequence} as seq,
    encode(sha256(convert_to(coalesce(string_agg(d,'' order by d collate "C"),''),'UTF8')),'hex') as h
    from (select ${timeColumns[table] ? quote(timeColumns[table]) + ',' : ''}encode(sha256(convert_to(to_jsonb(t)::text,'UTF8')),'hex') as d from ${relation(table)} t) as summary`
    })
    .join(' union all ')
  const { rows } = await db.query(sql)
  check(rows.length === tables.length, 'watermark tables')
  rows.sort((a, b) => a.name.localeCompare(b.name, 'en'))
  const counts = Object.fromEntries(rows.map((r) => [r.name, Number(r.n)]))
  check(counts.users, 'missing owner')
  return {
    at: info.at,
    rows: counts,
    latest: Object.fromEntries(rows.filter((r) => r.latest).map((r) => [r.name, r.latest])),
    fingerprint: sha(rows),
    mfa: info.mfa,
    enabledSites: info.enabled_sites,
    hidden: info.hidden,
    persistSeconds: info.persist_seconds,
  }
}
export async function watermark(pool) {
  const db = await pool.connect()
  try {
    await begin(db, true)
    const mark = await currentMark(db)
    await db.query('commit')
    return mark
  } catch (error) {
    await db.query('rollback')
    throw error
  } finally {
    db.release()
  }
}
async function identities(db) {
  const rows = await db.query(`select
    (select jsonb_agg(jsonb_build_array(uuid,token,token_hash,hidden) order by uuid collate "C") from public.clients)::text as probes,
    (select jsonb_agg(jsonb_build_array(uuid,username,passwd,session_version,totp_secret_enc,totp_enabled_at,recovery_code_hashes) order by uuid collate "C") from public.users)::text as accounts,
    (select jsonb_agg(jsonb_build_array(id,hidden,hide_url) order by id) from public.website_monitors)::text as sites`)
  return sha(rows.rows[0])
}
export async function captureWindow(pool, file, key, expected) {
  check(expected?.fingerprint && expected.at, 'source observation required')
  let marker
  const totals = await capture(pool, file, key, async (db, stream) => {
    const now = await currentMark(db)
    check(!now.mfa, 'MFA decision required')
    check(now.fingerprint === expected.fingerprint && now.at >= expected.at, 'source drift')
    marker = { snapshot: now.at, receipt: stream, rows: now.rows, fingerprint: now.fingerprint }
  })
  check(
    isDeepStrictEqual(marker.rows, Object.fromEntries(tables.map((k) => [k, totals[k].rows]))),
    'captured counts',
  )
  const end = await watermark(pool)
  check(end.fingerprint === marker.fingerprint, 'source drift during capture')
  return marker
}

export async function capture(pool, file, key, beforeSnapshot) {
  const db = await pool.connect()
  const stream = randomBytes(16).toString('hex')
  let handle,
    index = 0
  const totals = {}
  try {
    await begin(db, true)
    if (beforeSnapshot) await beforeSnapshot(db, stream)
    handle = await open(file, 'wx', 0o600)
    await handle.writeFile('SIGNAL1 ' + stream + '\n')
    const emit = async (text) => {
      const nonce = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', key, nonce)
      cipher.setAAD(Buffer.from(stream + ':' + index++))
      const body = cipher.update(gzipSync(text))
      await handle.writeFile(
        Buffer.concat([nonce, body, cipher.final(), cipher.getAuthTag()]).toString('base64') + '\n',
      )
    }
    const {
      rows: [{ at }],
    } = await db.query('select transaction_timestamp()::text as at')
    await emit(JSON.stringify({ at, tables }))
    for (const table of tables) {
      const shape = await describe(db, table)
      let sequence = null
      if (shape.some((c) => c.identity)) {
        const {
          rows: [s],
        } = await db.query(
          'select last_value::text as value,is_called as called from public.' + table + '_id_seq',
        )
        sequence = s
      }
      await emit(JSON.stringify({ table, shape, sequence }))
      totals[table] = await scan(db, table, shape, emit)
      await emit(JSON.stringify(totals[table]))
    }
    await emit(JSON.stringify({ complete: true, totals }))
    await handle.sync()
    await db.query('commit')
    return totals
  } catch (e) {
    await db.query('rollback')
    throw e
  } finally {
    db.release()
    await handle?.close()
  }
}
async function reconcile(db, table, read, totals, manifest) {
  let changed = 0
  const desc = JSON.parse(await read()),
    shape = await describe(db, table)
  check(desc.table === table && isDeepStrictEqual(desc.shape, shape), 'schema ' + table)
  check(Boolean(desc.sequence) === shape.some((c) => c.identity), 'identity ' + table)
  const pk = shape.filter((c) => c.pk).map((c) => quote(c.name))
  const patch = shape.filter((c) => !c.pk).map((c) => quote(c.name) + '=excluded.' + quote(c.name))
  const stageName = 'incoming_' + table
  await db.query(
    'create temporary table ' +
      stageName +
      ' (like ' +
      relation(table) +
      ' including indexes) on commit drop',
  )
  let block = await read()
  while (block.startsWith('[')) {
    await db.query(
      'insert into ' +
        stageName +
        ' select * from jsonb_populate_recordset(null::' +
        relation(table) +
        ',$1::jsonb)',
      [block],
    )
    block = await read()
  }
  totals[table] = JSON.parse(block)
  manifest[table] = { shape, totals: totals[table] }
  // Keys removed at source, including expired history, are reconciled only on an inactive stage.
  changed += (
    await db.query(
      'delete from ' +
        relation(table) +
        ' t where not exists (select from ' +
        stageName +
        ' s where ' +
        pk.map((k) => 's.' + k + '=t.' + k).join(' and ') +
        ')',
    )
  ).rowCount
  changed += (
    await db.query(
      'insert into ' +
        relation(table) +
        ' as t select * from ' +
        stageName +
        ' on conflict (' +
        pk.join(',') +
        ') do update set ' +
        patch.join(',') +
        ' where t.* is distinct from excluded.*',
    )
  ).rowCount
  await db.query('drop table ' + stageName)
  if (desc.sequence) {
    const {
      rows: [{ next }],
    } = await db.query('select greatest(coalesce(max(id),0)+1,$1::bigint) as next from public.' + table, [
      (BigInt(desc.sequence.value) + (desc.sequence.called ? 1n : 0n)).toString(),
    ])
    check(/^\d+$/.test(next), 'sequence')
    manifest[table].next = next
    await db.query('alter sequence public.' + table + '_id_seq restart with ' + next)
  }

  return changed
}
export async function inventory(pool) {
  const db = await pool.connect()
  try {
    await begin(db, true)
    const stats = {}
    for (const table of tables) {
      const shape = await describe(db, table)
      const {
        rows: [row],
      } = await db.query(
        'select pg_total_relation_size($1::regclass)::text as bytes, count(*)::text as rows from ' +
          relation(table),
        [relation(table)],
      )
      if (shape.some((c) => c.identity)) await db.query('select last_value from public.' + table + '_id_seq')
      stats[table] = row
    }
    const {
      rows: [info],
    } = await db.query(
      'select count(*) filter(where totp_enabled_at is not null)::int as mfa from public.users',
    )
    const {
      rows: [other],
    } = await db.query(
      "select count(*)::int as outside_scope from pg_tables where schemaname='public' and not(tablename=any($1))",
      [tables],
    )
    await db.query('commit')
    return { tables: stats, ...info, ...other }
  } catch (e) {
    await db.query('rollback')
    throw e
  } finally {
    db.release()
  }
}
async function lockTables(db) {
  await db.query('lock table ' + tables.map(relation).join(',') + ' in access exclusive mode')
}
async function recheck(db, manifest) {
  const missingRoute = await db.query(`select 1 from public.website_monitors m where not exists (
    select 1 from monitor_local.probe_routes r where r.monitor_id=m.id and r.revision=m.config_revision) limit 1`)
  check(missingRoute.rowCount === 0, 'missing website route')
  for (const table of tables) {
    const expected = manifest[table]
    const shape = await describe(db, table)
    check(expected && isDeepStrictEqual(shape, expected.shape), 'schema verification ' + table)
    check(isDeepStrictEqual(await scan(db, table, shape), expected.totals), 'row verification ' + table)
    if (shape.some((c) => c.identity)) {
      const {
        rows: [value],
      } = await db.query('select last_value::text as at,is_called as called from public.' + table + '_id_seq')
      const next = (BigInt(value.at) + (value.called ? 1n : 0n)).toString()
      check(next === expected.next, 'sequence verification ' + table)
    }
  }
}

// Caller holds the staging transaction until the decision and identity checks are committed.
export async function verifyStage(db) {
  await begin(db, false)
  const {
    rows: [state],
  } = await db.query(`
    select active,verified,last_snapshot from monitor_local.state where singleton for update`)
  check(state?.verified && !state.active, 'no inactive verified snapshot')
  const {
    rows: [receipt],
  } = await db.query(`
    select r.archive_id,r.manifest,to_char(r.snapshot_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as at
    from monitor_local.receipt r join monitor_local.state s
      on s.singleton=r.singleton and s.last_snapshot=r.snapshot_at
    where r.singleton for update of r`)
  check(receipt, 'missing restore manifest')
  await lockTables(db)
  await recheck(db, receipt.manifest)
  return { snapshot: receipt.at, receipt: receipt.archive_id, verifiedTables: tables.length }
}

export async function restore(pool, file, key, approval) {
  const db = await pool.connect(),
    input = createReadStream(file)
  const lines = createInterface({ input, crlfDelay: Infinity })
  const it = lines[Symbol.asyncIterator]()
  let changed = 0,
    index = 0
  const totals = {}
  try {
    const stream = (await it.next()).value?.match(/^SIGNAL1 ([0-9a-f]{32})$/)?.[1]
    check(stream, 'header')
    if (approval) check(approval.receipt === stream, 'wrong receipt')
    const read = async () => {
      const line = await it.next()
      check(!line.done, 'truncated')
      const raw = Buffer.from(line.value, 'base64')
      check(raw.toString('base64') === line.value, 'frame')
      const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12))
      decipher.setAAD(Buffer.from(stream + ':' + index++))
      decipher.setAuthTag(raw.subarray(-16))
      return gunzipSync(Buffer.concat([decipher.update(raw.subarray(12, -16)), decipher.final()]), {
        maxOutputLength: 128 * 1024 * 1024,
      }).toString()
    }
    const header = JSON.parse(await read())
    check(isDeepStrictEqual(header.tables, tables), 'version')
    await begin(db, false)
    const {
      rows: [stage],
    } = await db.query(
      `select active, last_snapshot is null or last_snapshot <= $1::timestamptz as fresh,
    current_database() ~ '^monitor_[a-z_]+$' as dedicated from monitor_local.state where singleton for update`,
      [header.at],
    )
    check(
      stage?.dedicated && stage.fresh && !stage.active,
      'target is active, stale or not a staging database',
    )
    await lockTables(db)
    let before
    if (approval) {
      const {
        rows: [time],
      } = await db.query('select ' + isoTime('$1::timestamptz') + ' as at', [header.at])
      check(approval.snapshot === time.at, 'approved time')
      before = await identities(db)
    }
    const manifest = {}
    await db.query('set constraints all deferred')
    // Only inside the locked, inactive, verified restore transaction. Preserve the source revisions exactly.
    await db.query('alter table public.website_monitors disable trigger cfm_website_config_revision')
    await db.query('alter table public.website_monitors disable trigger monitor_probe_route')
    for (const table of tables) {
      changed += await reconcile(db, table, read, totals, manifest)
    }
    check(
      isDeepStrictEqual(JSON.parse(await read()), { complete: true, totals }) && (await it.next()).done,
      'footer',
    )
    await db.query('alter table public.website_monitors enable trigger cfm_website_config_revision')
    await db.query('alter table public.website_monitors enable trigger monitor_probe_route')
    await db.query('set constraints all immediate')
    await recheck(db, manifest)
    if (approval) {
      check(
        isDeepStrictEqual(approval.rows, Object.fromEntries(tables.map((t) => [t, totals[t].rows]))),
        'row counts',
      )
      check(before === (await identities(db)), 'protected identity drift')
    }
    await db.query(
      `insert into monitor_local.receipt(singleton,snapshot_at,archive_id,manifest)
       values(true,$1,$2,$3::jsonb)
       on conflict(singleton) do update set snapshot_at=excluded.snapshot_at,archive_id=excluded.archive_id,manifest=excluded.manifest`,
      [header.at, stream, JSON.stringify(manifest)],
    )
    await db.query('update monitor_local.state set last_snapshot=$1, verified=true where singleton', [
      header.at,
    ])
    await db.query('commit')
    return { changed, totals }
  } catch (e) {
    await db.query('rollback')
    throw e
  } finally {
    db.release()
    lines.close()
    input.destroy()
  }
}
