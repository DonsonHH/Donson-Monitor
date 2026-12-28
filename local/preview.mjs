import { scratch } from './scratch.mjs'
import { initialize } from './db.mjs'
import { connect } from './config.mjs'
import { seed, report } from './fixtures.mjs'
import { serve } from './native/serve.mjs'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { writeFile, unlink, mkdir, readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
const port = Number(process.env.PREVIEW_PORT || 9479)
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Error('Invalid preview port')
const origin = 'http://127.0.0.1:' + port
const statePath = new URL('../.monitor-preview/preview-state.json', import.meta.url)
if (existsSync(statePath)) throw Error('A preview state file already exists. Check for an active preview.')
await mkdir(new URL('../.monitor-preview/', import.meta.url), { recursive: true, mode: 0o700 })
// Windows cleanup tools can remove live PostgreSQL's empty subdirectories from TEMP.
const cluster = await scratch(fileURLToPath(new URL('../.monitor-preview/', import.meta.url)))
const dir = join(cluster.dir, 'runtime')
let app, runtime, timer, check, published
const stop = new AbortController()
const stopped = new Promise((resolve) => stop.signal.addEventListener('abort', resolve, { once: true }))
function lostDatabase() {
  if (stop.signal.aborted) return
  console.error('The preview database stopped')
  process.exitCode = 1
  stop.abort()
}
process.on('SIGINT', () => stop.abort())
process.on('SIGTERM', () => stop.abort())
try {
  const pool = await cluster.create('monitor_preview')
  pool.on('error', lostDatabase)
  const runtimePassword = randomBytes(32).toString('hex')
  await initialize(pool, runtimePassword)
  runtime = connect({
    database: 'monitor_preview',
    user: 'cf_monitor_worker',
    host: '127.0.0.1',
    port: cluster.port,
    password: runtimePassword,
  })
  const { nodes, password } = await seed(pool)
  await pool.query(`insert into website_monitors(name,url,status,last_status_code,last_checked_at,last_latency_ms,hide_url)
  values ('个人主页','https://home.example.org','up',200,now(),82,false),
  ('项目文档','https://docs.example.org','up',200,now(),126,true),('文件服务','https://files.example.org','down',503,now(),418,true);
  insert into website_checks(monitor_id,config_revision,checked_at,ok,effective_status,latency_ms,status_code)
  select m.id,m.config_revision,now()-n*interval '12 min',not(m.id=3 and n<8),case when m.id=3 and n<8 then 'down' else 'up' end,
  85+(n%17)*2,case when m.id=3 and n<8 then 503 else 200 end from website_monitors m cross join generate_series(0,119) n;
  insert into website_checks(monitor_id,checked_at,ok,effective_status,latency_ms,source_type)
  select m.id,now()-interval '1 day'-n*interval '15 min',true,'up',70+n%8,'worker'
  from website_monitors m cross join generate_series(1,78) n`)
  await pool.query(
    `insert into ping_tasks(name,type,target,clients,interval_sec,all_clients) values ('DNS 边缘','tcp','dns.example.org:443','[]',120,1)`,
  )
  await pool.query(`insert into ping_records(client,task_id,time,value)
    select c.uuid,1,now()-n*interval '5 minutes', case when n%89=0 then -1 else 25+mod(n,14)+c.sort_order*3 end
    from clients c cross join generate_series(1,120) n`)
  app = await serve({
    pool: runtime,
    dir,
    origin,
    port,
    jwt: randomBytes(32).toString('hex'),
    sandbox: true,
  })
  let lastCheck = 0
  let busy = false
  async function tick() {
    if (busy || stop.signal.aborted) return
    busy = true
    try {
      const allowed = new Set(
        (
          await pool.query('select uuid,token_rotated_at from clients where token_rotated_at is null')
        ).rows.map((x) => x.uuid),
      )
      await Promise.all(nodes.filter((n) => n.i !== 7 && allowed.has(n.uuid)).map((n) => report(origin, n)))
      if (Date.now() - lastCheck > 60000) {
        lastCheck = Date.now()
        await pool.query(`insert into website_checks(monitor_id,config_revision,checked_at,ok,effective_status,latency_ms,status_code,source_type,effective_reason)
          select id,config_revision,now(),id<>3,case when id=3 then 'down' else 'up' end,
          case when id=3 then 418 else 68+floor(random()*48)::integer end,case when id=3 then 503 else 200 end,'worker',
          case when id=3 then 'http_status_mismatch' else 'status_in_expected_range' end from website_monitors
          where enabled and (id,url) in ((1,'https://home.example.org'),(2,'https://docs.example.org'),(3,'https://files.example.org'))`)
      }
    } finally {
      busy = false
    }
  }
  await tick()
  timer = setInterval(
    () =>
      tick().catch(() => {
        if (existsSync(join(cluster.dir, 'pg', 'postmaster.pid'))) console.error('Sample report failed')
        else lostDatabase()
      }),
    8000,
  )
  const pgPid = (await pool.query('select pg_backend_pid() as pid')).rows[0].pid
  stop.signal.throwIfAborted()
  const state = JSON.stringify({
    origin,
    dir,
    pgPid,
    node: process.pid,
    pgPort: cluster.port,
    username: 'preview',
    password,
  })
  await writeFile(statePath, state, { mode: 0o600, flag: 'wx' })
  published = state
  console.log(
    'Synthetic preview ready',
    origin,
    '· local sign-in details in .monitor-preview/preview-state.json',
  )
  const stopFile = join(cluster.dir, 'stop')
  check = setInterval(() => {
    if (existsSync(stopFile)) stop.abort()
  }, 1000)
  await Promise.race([app.done, stopped])
} catch (e) {
  if (!stop.signal.aborted) {
    console.error('Preview failed', e.code || e.name)
    process.exitCode = 1
  }
} finally {
  stop.abort()
  clearInterval(check)
  clearInterval(timer)
  // A failed cluster shutdown must not leave the temporary password behind.
  for (const cleanup of [
    async () => {
      if (published && (await readFile(statePath, 'utf8')) === published) await unlink(statePath)
    },
    () => app?.close(),
    () => runtime?.end(),
    () => cluster.close({ stopping: process.exitCode === 1 }),
  ]) {
    try {
      await cleanup()
    } catch (e) {
      if (e.code !== 'ENOENT') {
        console.error('Preview cleanup failed', e.code || e.name)
        process.exitCode = 1
      }
    }
  }
}
