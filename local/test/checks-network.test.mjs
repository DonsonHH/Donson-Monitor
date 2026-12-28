import { test } from 'node:test'
import assert from 'node:assert/strict'
import { checkTarget } from '../native/checks/outbound.mjs'

const site = {
  url: 'https://status.example.org/',
  method: 'HEAD',
  expected_status_min: 200,
  expected_status_max: 399,
  timeout_sec: 1,
}
const answer = [{ address: '8.8.8.8', family: 4 }]

test('a direct check validates the entire DNS answer before dialing only the pinned destination', async () => {
  const calls = []
  const request = async ({ url, destination, method }) => {
    calls.push({ host: url.hostname, destination, method })
    return { status: 204 }
  }
  const ok = await checkTarget(site, { lookup: async () => answer, request })
  assert.equal(ok.ok, true)
  assert.equal(ok.status_code, 204)
  assert.equal(ok.effective_reason, 'status_in_expected_range')
  assert.deepEqual(calls, [{ host: 'status.example.org', destination: answer[0], method: 'HEAD' }])
  const privateAnswers = [
    '10.0.0.2',
    '127.0.0.1',
    '192.0.0.6',
    '169.254.169.254',
    '100.96.0.1',
    '::1',
    '::ffff:127.0.0.1',
    '2002:7f00:1::',
    'fc00::1',
    'fe80::1',
    '64:ff9b::1',
  ]
  for (const address of privateAnswers) {
    const result = await checkTarget(site, {
      lookup: async () => [...answer, { address, family: address.includes(':') ? 6 : 4 }],
      request,
    })
    assert.equal(result.ok, false, address)
    assert.equal(result.effective_reason, 'unsafe_host', address)
  }
  assert.equal(calls.length, 1)
})

test('redirects never trigger a followup and a non-public destination fails closed', async () => {
  let requests = 0
  const check = (location) =>
    checkTarget(site, {
      lookup: async (name) => (name === 'private.example.org' ? [{ address: '192.168.1.1' }] : answer),
      request: async () => {
        requests++
        return { status: 302, location }
      },
    })
  for (const next of [
    'http://127.1',
    'https://[::1]/',
    'ftp://example.org',
    'https://private.example.org/',
    'https://user:pw@other.example.org/',
  ]) {
    const result = await check(next)
    assert.equal(result.ok, false)
    assert.equal(result.effective_reason, 'unsafe_redirect')
  }
  assert.equal((await check('/login')).status_code, 302)
  assert.equal(requests, 6)
})

test('redirect fragments are local to the browser and cannot conceal a forbidden destination', async () => {
  let requests = 0
  const check = (location) =>
    checkTarget(site, {
      lookup: async (host) => host === 'local.example.org' ? [{ address: '192.168.0.1' }] : answer,
      request: async () => {
        requests++
        return { status: 302, location }
      },
    })
  for (const location of ['/#section', '#local', 'https://news.example.org/help#section']) {
    const result = await check(location)
    assert.equal(result.ok, true)
    assert.equal(result.status_code, 302)
  }
  for (const location of ['//local.example.org/#safe', 'https://127.0.0.1/#page', 'https://a:b@example.org/#x', 'ftp://example.org/#x']) {
    assert.equal((await check(location)).effective_reason, 'unsafe_redirect')
  }
  assert.equal(requests, 7)
  assert.equal((await checkTarget({ ...site, url: site.url + '#a' })).effective_reason, 'unsafe_host')
})

test('default status window tolerates reachable challenges, explicit windows do not', async () => {
  const io = { lookup: async () => answer, request: async () => ({ status: 403 }) }
  assert.equal((await checkTarget(site, io)).effective_reason, 'reachable_challenge')
  assert.equal((await checkTarget({ ...site, expected_status_max: 299 }, io)).ok, false)
  const invalid = await checkTarget({ ...site, url: 'http://0177.0.0.1' }, io)
  assert.equal(invalid.effective_reason, 'unsafe_host')
  const failed = await checkTarget(site, {
    lookup: async () => {
      throw Error('internal DNS details')
    },
  })
  assert.equal(failed.effective_reason, 'dns_error')
  assert.ok(!JSON.stringify(failed).includes('internal'))
})

// Use an ephemeral loopback receiver to exercise Node's actual HTTP transport.
// This test never supplies a network target to a site or a notification rule.
test('HTTP pins the peer without changing Host, caps provider responses and observes cancellation', async (t) => {
  const { createServer } = await import('node:http')
  const { once } = await import('node:events')
  const { requestPinned } = await import('../native/checks/outbound.mjs')
  const hosts = []
  const server = createServer((req, res) => {
    hosts.push(req.headers.host)
    if (req.url === '/hang') return
    if (req.url === '/large') {
      res.writeHead(200)
      res.end('x'.repeat(17000))
      return
    }
    res.writeHead(202, { 'Content-Type': 'application/json' })
    res.end('{"ok":true}')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  })
  const host = 'monitor-fixture.invalid:' + server.address().port
  const send = (path, ms = 2000) =>
    requestPinned({
      url: new URL('http://' + host + path),
      destination: { address: '127.0.0.1', family: 4 },
      method: 'GET',
      readBody: true,
      signal: AbortSignal.timeout(ms),
    })
  const ok = await send('/ok')
  assert.equal(ok.status, 202)
  assert.equal(ok.body, '{"ok":true}')
  assert.deepEqual(hosts, [host])
  await assert.rejects(send('/large'))
  await assert.rejects(send('/hang', 120), { name: 'AbortError' })
})

test('malformed and local destinations never reach DNS or the transport', async () => {
  let lookups = 0,
    requests = 0
  const io = {
    lookup: async () => {
      lookups++
      return answer
    },
    request: async () => {
      requests++
      return { status: 200 }
    },
  }
  for (const url of [
    'https://user:bad@example.org',
    'https://example.org/#credentials',
    'http://0x7f000001',
    'file:///tmp/fixture',
    'http://device.local',
    'https://a.internal',
    'https://[2001:db8::5]',
    'tcp://127.0.0.1:8080',
    'tcp://host.example.org',
    'tcp://[fc00::a]:25',
  ]) {
    const result = await checkTarget({ ...site, url, method: url.startsWith('tcp') ? 'TCP' : 'GET' }, io)
    assert.equal(result.effective_reason, 'unsafe_host', url)
  }
  assert.equal(lookups, 0)
  assert.equal(requests, 0)
})
