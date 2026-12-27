import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { request } from 'node:http'
import { scratch, freePort } from './scratch.mjs'
import { start } from './server.mjs'
import { prepare, install } from './setup.mjs'

test('a fresh owner can sign in without an imported snapshot or preview credentials', async (t) => {
  const cluster = await scratch()
  let service
  t.after(async () => {
    await service?.close()
    await cluster.close()
  })
  const root = join(cluster.dir, 'private')
  const origin = 'https://monitor.example.org'
  await assert.rejects(prepare(root, 'http://monitor.example.org'))
  await prepare(root, origin)
  await assert.rejects(prepare(root, origin))
  const read = async (name) => JSON.parse(await readFile(join(root, name + '.json'), 'utf8'))
  const settings = await read('setup')
  const db = await cluster.create('monitor_fresh')
  const { host, port, user, database, password } = db.options
  settings.target = { host, port, user, database, password }
  settings.port = await freePort()
  await writeFile(join(root, 'setup.json'), JSON.stringify(settings))
  await install(root)
  await assert.rejects(install(root))
  const runtime = await read('runtime')
  assert.equal(runtime.target.user, 'cf_monitor_worker')
  for (const field of ['archiveKey', 'runtimePassword', 'owner', 'source']) assert.ok(!(field in runtime))
  assert.ok(!JSON.stringify(runtime).includes(password))
  const owner = await read('first-login')
  assert.ok(!JSON.stringify(runtime).includes(owner.password))
  assert.equal((await db.query('select 1 from public.clients')).rowCount, 0)
  assert.equal((await db.query('select 1 from public.users')).rowCount, 1)
  service = await start(runtime)
  const send = (path, body) =>
    new Promise((resolve, reject) => {
      const req = request(
        {
          hostname: '127.0.0.1',
          port: runtime.port,
          path,
          method: body ? 'POST' : 'GET',
          headers: {
            Host: new URL(origin).host,
            Origin: origin,
            'Content-Type': 'application/json',
            'CF-Connecting-IP': '192.0.2.10',
          },
        },
        (res) => {
          res.resume()
          resolve(res.statusCode)
        },
      )
      req.on('error', reject).end(body ? JSON.stringify(body) : undefined)
    })
  assert.equal(await send('/api/preview'), 404)
  assert.equal(await send('/api/admin/clients'), 401)
  assert.equal(await send('/api/login', owner), 200)
  let audits = 0
  for (let i = 0; i < 40 && audits === 0; i++) {
    await new Promise((resolve) => setTimeout(resolve, 50))
    audits = (await db.query("select 1 from audit_logs where action='login'")).rowCount
  }
  assert.equal(audits, 1)
})
