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
import WebSocket from 'ws'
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
})
