import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { once } from 'node:events'
import WebSocket from 'ws'
import { serve } from '../native/serve.mjs'
import { freePort } from '../scratch.mjs'

test('a normal page-reading budget cannot silently exhaust independent real-time handshakes', async (t) => {
  const port = await freePort(),
    origin = 'http://127.0.0.1:' + port
  const app = await serve({
    origin,
    port,
    sandbox: true,
    modules: {
      fleet: ({ api }) => {
        api.socket('/api/public/live', 'public', () => (socket) => socket.send('connected'))
        return {}
      },
    },
  })
  t.after(() => app.close())
  for (let i = 0; i < 62; i++) {
    const res = await fetch(origin + '/api/setup/status')
    assert.equal(res.status, 200)
    await res.text()
  }
  const socket = new WebSocket(origin.replace('http', 'ws') + '/api/public/live', { origin })
  const [data] = await once(socket, 'message')
  assert.equal(String(data), 'connected')
  socket.terminate()
})
