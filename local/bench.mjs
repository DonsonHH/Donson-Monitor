import { scratch, freePort } from './scratch.mjs'
import { initialize } from './db.mjs'
import { seed, report } from './fixtures.mjs'
import { serve } from './runtime.mjs'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { readFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import WebSocket from 'ws'
import { once } from 'node:events'
const db = await scratch()
let app, socket
try {
  const pool = await db.create('monitor_bench')
  await initialize(pool)
  const { nodes } = await seed(pool)
  const port = await freePort(),
    origin = 'http://127.0.0.1:' + port
  app = await serve({
    pool,
    port,
    origin,
    dir: join(db.dir, 'runtime'),
    jwt: randomBytes(32).toString('hex'),
    sandbox: true,
  })
  const tick = () => Promise.all(nodes.filter((n) => n.i !== 7).map((n) => report(origin, n)))
  await tick()
  const { token } = await (await fetch(origin + '/api/ws/live-token')).json()
  socket = new WebSocket(origin.replace('http', 'ws') + '/api/ws/live', ['cf-monitor-viewer', token], {
    origin,
  })
  let frames = 0,
    bytes = 0
  socket.on('message', (d) => {
    frames++
    bytes += d.length
  })
  await once(socket, 'open')
  const latencies = []
  const ps = async () => {
    if (process.platform !== 'linux') return {}
    const root = Number((await readFile(join(db.dir, 'pg', 'postmaster.pid'), 'utf8')).split('\n')[0])
    const data = execFileSync('ps', ['-o', 'pid=,ppid=,rss=', '-e'], { encoding: 'utf8' })
      .trim()
      .split('\n')
      .map((l) => l.trim().split(/\s+/).map(Number))
    const pids = data.filter(
      ([pid, ppid]) => [root, app.pid, process.pid].includes(pid) || ppid === root,
    )
    let ticks = 0,
      pss = 0
    for (const [pid] of pids) {
      const line = (await readFile('/proc/' + pid + '/stat', 'utf8')).split(' ')
      ticks += Number(line[13]) + Number(line[14])
      pss += Number(
        (await readFile('/proc/' + pid + '/smaps_rollup', 'utf8')).match(/\nPss:\s+(\d+)/)?.[1] || 0,
      )
    }
    return { ticks, pssKiB: pss, rssKiB: pids.reduce((n, p) => n + p[2], 0) }
  }
  const before = await ps(),
    start = performance.now()
  let bootstrapBytes = 0
  for (let i = 0; i < 24; i++) {
    const at = performance.now()
    if (i % 8 === 0) await tick()
    const a = performance.now(),
      res = await fetch(origin + '/api/public/bootstrap')
    const body = await res.text()
    if (!res.ok || JSON.parse(body).live.online.length !== 8) throw Error('Live drift')
    bootstrapBytes = Buffer.byteLength(body)
    latencies.push(performance.now() - a)
    await delay(Math.max(0, 1000 - performance.now() + at))
  }
  const after = await ps()
  const seconds = (performance.now() - start) / 1000
  const {
    rows: [sizes],
  } = await pool.query(
    "select pg_database_size(current_database())::int as database_bytes,pg_total_relation_size('records')::int as records_bytes,(select count(*)::int from records) as samples",
  )
  latencies.sort((a, b) => a - b)
  console.log(
    JSON.stringify({
      platform: process.platform,
      arch: process.arch,
      seconds,
      online: 8,
      reporters: 9,
      viewers: 1,
      frames,
      bytes,
      bootstrapBytes,
      p50ms: latencies[11],
      p95ms: latencies[22],
      ...sizes,
      ...after,
      cpuCorePercent:
        process.platform === 'linux'
          ? ((after.ticks - before.ticks) / Number(execFileSync('getconf', ['CLK_TCK'])) / seconds) * 100
          : undefined,
      dirKiB:
        process.platform === 'linux'
          ? Number(execFileSync('du', ['-sk', db.dir]).toString().split(/\s+/)[0])
          : undefined,
    }),
  )
} finally {
  socket?.terminate()
  await app?.close()
  await db.close()
}
