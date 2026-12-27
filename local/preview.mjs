import { scratch } from './scratch.mjs'
import { initialize } from './db.mjs'
import { seed, report } from './fixtures.mjs'
import { serve } from './runtime.mjs'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { writeFile, unlink, mkdir } from 'node:fs/promises'
const port = Number(process.env.PREVIEW_PORT || 9462)
const origin = 'http://127.0.0.1:' + port
await mkdir(new URL('../.monitor-preview/', import.meta.url), { recursive: true })
// Windows cleanup tools can remove live PostgreSQL's empty subdirectories from TEMP.
const cluster = await scratch(fileURLToPath(new URL('../.monitor-preview/', import.meta.url)))
const dir = join(cluster.dir, 'runtime')
let app,
  timer,
  closing = false
const statePath = new URL('../.monitor-preview/preview-state.json', import.meta.url)
async function stop() {
  if (closing) return
  closing = true
  clearInterval(timer)
  await app?.close()
  await cluster.close()
  await unlink(statePath).catch(() => {})
}
process.on('SIGINT', stop)
process.on('SIGTERM', stop)
try {
  const pool = await cluster.create('monitor_preview')
  await initialize(pool)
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
  app = await serve({
    pool,
    dir,
    origin,
    port,
    jwt: randomBytes(32).toString('hex'),
    sandbox: true,
    demo: password,
  })
  let busy = false
  async function tick() {
    if (busy || closing) return
    busy = true
    try {
      await Promise.all(nodes.filter((n) => n.i !== 7).map((n) => report(origin, n)))
    } finally {
      busy = false
    }
  }
  await tick()
  timer = setInterval(() => tick().catch(() => console.error('Sample report failed')), 8000)
  const pgPid = (await pool.query('select pg_backend_pid() as pid')).rows[0].pid
  await writeFile(
    statePath,
    JSON.stringify({ origin, dir, pgPid, node: process.pid, worker: app.pid, pgPort: cluster.port }),
    { mode: 0o600 },
  )
  console.log('Synthetic preview ready', origin)
  const stopFile = join(cluster.dir, 'stop')
  const { existsSync } = await import('node:fs')
  const check = setInterval(() => {
    if (existsSync(stopFile)) void stop()
  }, 1000)
  await app.done
  clearInterval(check)
  await stop()
} catch (e) {
  console.error(e.code || e.message)
  await stop()
  process.exitCode = 1
}
