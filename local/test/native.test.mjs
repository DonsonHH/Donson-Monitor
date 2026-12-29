import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { freePort } from '../scratch.mjs'
import { writeFile, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { serve } from '../native/serve.mjs'
import { problem } from '../native/http.mjs'

async function service(t, extra = {}) {
  const port = await freePort()
  const origin = 'http://127.0.0.1:' + port
  const modules = {
    identity: () => ({
      authorize() {
        throw problem(401, 'sign_in', '请先登录')
      },
    }),
    fleet: ({ api }) => {
      api.route('GET', '/api/session', 'auth', () => ({ authenticated: false }))
      api.route('POST', '/api/login', 'auth', () => ({ authenticated: true }))
      api.socket('/api/admin/live', 'session', () => () => {})
      api.route('GET', '/api/public/bootstrap', 'public', () => ({ clients: [] }))
      api.route('POST', '/api/admin/change', 'session', () => ({ changed: true }))
      api.route('POST', '/api/clients/report', 'agent', ({ body }) => ({ value: body.value }))
      api.route('GET', '/api/public/node/:id', 'public', ({ params }) => ({ id: params.id }))
      api.route('GET', '/api/public/fail', 'public', () => {
        throw Error('never-leak-payload')
      })
      api.socket('/api/public/live', 'public', () => (ws) => ws.send('ready'))
      return {}
    },
  }
  const app = await serve({
    port,
    origin,
    modules,
    sandbox: true,
    jwt: randomBytes(32).toString('hex'),
    ...extra,
  })
  t.after(() => app.close())
  return { origin, app, get: (path, options) => fetch(origin + path, options) }
}

test('readiness and origin checks isolate browser, agent and administrator requests', async (t) => {
  const { get, origin } = await service(t)
  const reply = await get('/api/setup/status')
  assert.equal(reply.status, 200)
  assert(reply.headers.get('content-security-policy').includes(origin.replace('http:', 'ws:')))
  assert.deepEqual(await reply.json(), { provider: 'local-postgresql', setup_complete: true })
  assert.match(reply.headers.get('cache-control'), /no-store/)
  assert.equal((await get('/api/not-in-app')).status, 404)
  assert.equal((await get('/api/public/node/a%2fb')).status, 400)
  assert.equal((await get('/api/admin/change', { method: 'POST', headers: { Origin: origin } })).status, 401)
  assert.equal(
    (await get('/api/admin/change', { method: 'POST', headers: { Origin: 'https://other.example.org' } }))
      .status,
    403,
  )
  const agent = await get('/api/clients/report', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{"value":0}',
  })
  assert.deepEqual(await agent.json(), { value: 0 })
  assert.equal(
    (
      await get('/api/clients/report', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '[0]',
      })
    ).status,
    400,
  )
  const failure = await get('/api/public/fail')
  assert.equal(failure.status, 500)
  assert.doesNotMatch(await failure.text(), /never-leak/)
})
import { once } from 'node:events'
import { request } from 'node:http'
import { createServer } from 'node:net'
import WebSocket from 'ws'
test('the public listener serves probes and visitors but no browser authentication or private stream', async (t) => {
  const { get, origin } = await service(t, { sandbox: false })
  for (const [method, path] of [
    ['GET', '/api/session'],
    ['POST', '/api/login'],
    ['POST', '/api/admin/change'],
  ]) {
    const res = await get(path, { method, headers: { Origin: origin, Cookie: 'dm_session=sample' } })
    assert.equal(res.status, 404, path)
    assert.equal(res.headers.get('set-cookie'), null)
  }
  const ws = new WebSocket(origin.replace('http:', 'ws:') + '/api/admin/live', { origin })
  assert.match((await once(ws, 'error'))[0].message, /404/)
  assert.equal((await get('/api/public/bootstrap')).status, 200)
  assert.equal((await get('/api/clients/report', { method: 'POST' })).status, 200)
})
test('only the separate loopback console accepts login and private sockets, even with copied headers', async (t) => {
  const adminPort = await freePort()
  const { origin, app } = await service(t, { sandbox: false, adminPort })
  const desk = `http://monitor.localhost:${adminPort}`
  const visitor = new URL(origin)
  const query = (port, path, source, extra = {}) =>
    new Promise((resolve, reject) => {
      const headers = { Host: new URL(source).host, Origin: source, ...extra }
      request(
        {
          hostname: '127.0.0.1',
          port,
          path,
          headers,
          method: path === '/api/login' || path === '/api/clients/report' ? 'POST' : 'GET',
        },
        (res) => {
          res.resume()
          resolve(res.statusCode)
        },
      )
        .on('error', reject)
        .end()
    })
  assert.equal(await query(adminPort, '/api/login', desk), 200)
  assert.equal(await query(adminPort, '/api/login', desk, { Origin: origin }), 403)
  assert.equal(await query(adminPort, '/api/login', origin), 404)
  assert.equal(await query(adminPort, '/api/clients/report', desk), 404)
  assert.equal(await query(visitor.port, '/api/login', desk), 404)
  assert.equal(
    await query(visitor.port, '/api/session', origin, { 'X-Forwarded-Host': new URL(desk).host }),
    404,
  )
  const ws = new WebSocket(`ws://127.0.0.1:${adminPort}/api/admin/live`, {
    headers: { Host: new URL(desk).host },
    origin: desk,
  })
  assert.match((await once(ws, 'error'))[0].message, /401/)
  await app.close()
  await app.done
  await assert.rejects(query(adminPort, '/api/session', desk))
  await assert.rejects(query(visitor.port, '/api/public/bootstrap', origin))
})
test('a conflicting console port fails startup without leaving a partial service', async (t) => {
  const busy = createServer()
  busy.listen(0, '127.0.0.1')
  await once(busy, 'listening')
  t.after(() => busy.close())
  const port = await freePort()
  const options = { port, origin: 'https://monitor.example.org', modules: {} }
  await assert.rejects(serve({ ...options, adminPort: port }), /console port/)
  await assert.rejects(serve({ ...options, adminPort: busy.address().port }), { code: 'EADDRINUSE' })
  await assert.rejects(fetch(`http://127.0.0.1:${port}/api/setup/status`))
})
test('real WebSockets reject foreign origins, accept a same-origin browser and drain cleanly', async (t) => {
  const { origin, app } = await service(t)
  const dial = (source) =>
    new WebSocket(origin.replace('http:', 'ws:') + '/api/public/live', {
      origin: source,
      handshakeTimeout: 2000,
    })
  const denied = dial('https://outside.example.org')
  const [reason] = await once(denied, 'error')
  assert.match(reason.message, /403/)
  const ws = dial(origin)
  const [message] = await once(ws, 'message')
  assert.equal(String(message), 'ready')
  const closed = once(ws, 'close')
  await app.close()
  assert.equal((await closed)[0], 1001)
  await app.done
})

test('an unknown page has a usable recovery route, missing assets and API URLs stay 404', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'monitor-web-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(join(dir, 'index.html'), '<main>test</main>')
  const { get } = await service(t, { staticRoot: dir })
  const unknown = await get('/invalid-page', { headers: { Accept: 'text/html' } })
  assert.equal(unknown.status, 404)
  assert.match(unknown.headers.get('content-type'), /text\/html/)
  assert.equal(await unknown.text(), '<main>test</main>')
  for (const path of [
    '/api',
    '/api/unused',
    '/__tick',
    '/assets/not-a-build.js',
    '/.env',
    '/local/runtime.json',
  ]) {
    const r = await get(path, { headers: { Accept: 'text/html' } })
    assert.equal(r.status, 404)
    assert.match(r.headers.get('content-type'), /application\/json/)
  }
  assert.equal((await get('/instance/abc')).status, 200)
  assert.equal((await get('/admin/settings/system')).status, 200)
  const publicSite = await service(t, { staticRoot: dir, sandbox: false })
  for (const path of ['/admin', '/admin/', '/admin/login', '/login', '/admin/settings/system', '/ADMIN']) {
    const response = await publicSite.get(path, { headers: { Accept: 'text/html' } })
    assert.equal(response.status, 404, path)
    assert.match(response.headers.get('content-type'), /application\/json/)
  }
  assert.equal(await (await publicSite.get('/nodes')).text(), '<main>test</main>')
})
