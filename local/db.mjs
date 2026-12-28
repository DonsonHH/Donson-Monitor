import { readFile } from 'node:fs/promises'

// Every file runs inside one transaction against an empty dedicated database.
// Existing installations already satisfy this data contract. Never replay it on upgrade.
const schema = ['01-tables.sql', '02-invariants.sql', '03-permissions.sql', '04-defaults.sql']
export async function initialize(pool, runtimePassword, initialOwner) {
  const sql = await pool.connect()
  try {
    await sql.query('begin')
    const {
      rows: [state],
    } = await sql.query(`select current_database() as name,
      exists(select 1 from pg_tables where schemaname in ('public','cfm_internal','monitor_local')) as populated,
      exists(select 1 from pg_roles where rolname='cf_monitor_worker') as role,
      exists(select 1 from pg_database where not datistemplate and datname not in ('postgres',current_database())) as shared`)
    if (!/^monitor_[a-z_]+$/.test(state.name) || state.populated)
      throw Error('A new dedicated monitor database is required')
    if (runtimePassword !== undefined) {
      if (!/^[a-f0-9]{64}$/.test(runtimePassword) || state.shared || state.role)
        throw Error('A new dedicated cluster and a generated password are required')
      // PostgreSQL role DDL cannot use protocol placeholders. Only a 64-character lowercase hex value is accepted.
      await sql.query(`create role cf_monitor_worker login noinherit password '${runtimePassword}'`)
    } else if (!state.role) {
      await sql.query('create role cf_monitor_worker nologin noinherit')
    }
    for (const name of schema)
      await sql.query(await readFile(new URL('./database/' + name, import.meta.url), 'utf8'))
    if (initialOwner) {
      if (!runtimePassword || !initialOwner.hash || !initialOwner.username || !initialOwner.id)
        throw Error('Incomplete owner')
      await sql.query('insert into public.users(uuid,username,passwd) values ($1,$2,$3)', [
        initialOwner.id,
        initialOwner.username,
        initialOwner.hash,
      ])
      await sql.query('update monitor_local.state set active=true,verified=true where singleton')
    }
    await sql.query('commit')
  } catch (error) {
    await sql.query('rollback')
    throw error
  } finally {
    sql.release()
  }
}
