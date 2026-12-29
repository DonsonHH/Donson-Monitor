import { createServer } from 'node:http'
import { once } from 'node:events'
import { WebSocketServer, WebSocket } from 'ws'
import { consolePort } from '../config.mjs'
import { router, headers, json, problem, failure, rejectSocket, limiter } from './http.mjs'
import { assets } from './static.mjs'
import { registerThroughput } from './throughput.mjs'
import { policyRefresh } from './policies.mjs'
import { scanSeconds, scheduleChecks } from './checks/schedule.mjs'

async function productionModules() {
  const [{ createIdentity }, { createChecks }, { createFleet }] = await Promise.all([
    import('./identity/index.mjs'),
    import('./checks/index.mjs'),
    import('./fleet/index.mjs'),
  ])
  return { identity: createIdentity, checks: createChecks, fleet: createFleet }
}

function clients(server, s, entry) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024, perMessageDeflate: false })
  const awaiting = new WeakSet()
  const pulse = setInterval(() => {
    for (const client of wss.clients) {
      if (client.readyState !== WebSocket.OPEN || awaiting.has(client)) client.terminate()
      else {
        awaiting.add(client)
        client.ping()
      }
    }
  }, 25000)
  pulse.unref()
  let draining = false
  server.on('upgrade', async (req, socket, head) => {
    socket.once('error', () => socket.destroy())
    socket.setTimeout(8500, () => socket.destroy())
    socket.pause()
    try {
      if (wss.clients.size >= 1024) throw problem(503, 'busy')
      const accept = await s.api.dispatch(req, null, entry, true)
      if (typeof accept !== 'function' || draining) throw problem(503, 'unavailable')
      if (socket.destroyed) return
      socket.setTimeout(0)
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.once('error', () => ws.terminate())
        ws.on('pong', () => awaiting.delete(ws))
        try {
          Promise.resolve(accept(ws)).catch(() => ws.close(1011))
        } catch {
          ws.close(1011)
        }
        socket.resume()
      })
    } catch (error) {
      rejectSocket(socket, error)
    }
  })
  return () => {
    draining = true
    clearInterval(pulse)
    for (const client of wss.clients) client.close(1001, 'Restart')
    wss.close()
  }
}

export async function serve(options) {
  const { port, adminPort, origin, modules, snapshot, sandbox = false, schedule = false } = options
  if (new URL(origin).origin !== origin || !Number.isInteger(port) || port < 1 || port > 65535)
    throw Error('Expected canonical origin and port')
  if (schedule && (snapshot || sandbox)) throw Error('Isolated services cannot schedule jobs')
  if (adminPort !== undefined && (sandbox || snapshot))
    throw Error('Isolated services cannot open a console port')
  const entries = [
    {
      port,
      origin,
      access: sandbox ? 'preview' : 'public',
      staticFile: await assets(options.staticRoot, sandbox),
    },
  ]
  if (adminPort !== undefined)
    entries.push({
      port: consolePort(options),
      origin: `http://monitor.localhost:${adminPort}`,
      access: 'console',
      staticFile: await assets(undefined, true),
    })
  const factories = modules ?? (await productionModules())
  const s = {
    websitePolicy: [],
    ...options,
    sandbox,
    schedule,
    limit: limiter(),
    audit: (...args) => s.identity.audit(...args),
  }
  s.api = router(s)
  const policies = policyRefresh(s)
  s.refreshPolicies = policies.refresh
  s.api.route('GET', '/api/setup/status', 'public', () => ({
    provider: 'local-postgresql',
    setup_complete: true,
  }))
  registerThroughput(s)
  for (const key of ['identity', 'checks', 'fleet']) if (factories[key]) s[key] = factories[key](s)
  let draining = false
  const active = new Set()
  const connections = new Set()
  const listeners = entries.map((entry) => {
    const server = createServer(
      { maxHeaderSize: 16384, requestTimeout: 15000, headersTimeout: 10000 },
      (req, res) => {
        headers(res, entry.origin)
        if (snapshot || sandbox) res.setHeader('X-Monitor-Mode', snapshot ? 'candidate' : 'preview')
        const run = async () => {
          try {
            if (draining) throw problem(503, 'restart')
            await s.api.dispatch(req, res, entry)
          } catch (error) {
            if (res.headersSent || res.destroyed) return res.destroy()
            if (!req.complete) {
              res.setHeader('Connection', 'close')
              req.resume()
            }
            const { status, code, message } = failure(error)
            res.statusCode = status
            await json(req, res, { error: code, message })
          }
        }
        const request = run()
          .catch(() => res.destroy())
          .finally(() => active.delete(request))
        active.add(request)
      },
    )
    server.maxConnections = 1300
    server.keepAliveTimeout = 5000
    server.on('connection', (socket) => {
      connections.add(socket)
      socket.once('close', () => connections.delete(socket))
    })
    return {
      server,
      port: entry.port,
      disconnect: clients(server, s, entry),
      done: new Promise((resolve) => server.once('close', resolve)),
    }
  })
  const done = Promise.race(listeners.map((listener) => listener.done))
  let timer, closing
  const close = () =>
    (closing ??= (async () => {
      draining = true
      clearInterval(timer)
      for (const { disconnect } of listeners) disconnect()
      const force = setTimeout(() => {
        for (const socket of connections) socket.destroy()
      }, 1500)
      force.unref()
      const stopped = listeners.filter(({ server }) => server.listening)
      for (const { server } of stopped) server.close()
      await Promise.allSettled([...active])
      await s.checks?.close?.()
      await policies.close()
      await s.fleet?.close?.()
      await s.identity?.close?.()
      await Promise.all(stopped.map((listener) => listener.done))
      clearTimeout(force)
    })())
  try {
    await s.fleet?.start?.()
    for (const { server, port } of listeners) {
      server.listen(port, '127.0.0.1')
      await once(server, 'listening')
    }
    if (schedule) {
      timer = setInterval(scheduleChecks(s.checks), scanSeconds * 1000)
      timer.unref()
    }
    return { done, close, services: s }
  } catch (error) {
    await close()
    throw error
  }
}
