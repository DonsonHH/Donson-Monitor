import { BlockList, isIP, connect } from 'node:net'
import { Resolver } from 'node:dns/promises'
import { request as http } from 'node:http'
import { request as https } from 'node:https'

// Only globally routable unicast destinations. Check literals on save and every
// DNS answer again at delivery time. No subsequent untrusted resolver lookup.
const reserved = new BlockList()
for (const range of [
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.0.0.0/24',
  '192.0.2.0/24',
  '192.88.99.0/24',
  '192.168.0.0/16',
  '198.18.0.0/15',
  '198.51.100.0/24',
  '203.0.113.0/24',
  '224.0.0.0/3',
  '2001::/23',
  '2001:db8::/32',
  '2002::/16',
  '3fff::/20',
]) {
  const [address, size] = range.split('/')
  reserved.addSubnet(address, Number(size), isIP(address) === 6 ? 'ipv6' : 'ipv4')
}
const globalV6 = new BlockList()
globalV6.addSubnet('2000::', 3, 'ipv6')
class TargetError extends Error {}
function publicAddress(address) {
  const family = isIP(address)
  if (
    !family ||
    address.includes('%') ||
    (family === 6 && !globalV6.check(address, 'ipv6')) ||
    reserved.check(address, family === 6 ? 'ipv6' : 'ipv4')
  )
    throw new TargetError('unsafe_host')
  return { address, family }
}
export function hostname(host) {
  const name = host
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '')
  if (isIP(name)) return publicAddress(name).address
  if (
    name.length > 253 ||
    !name.includes('.') ||
    /(?:^|\.)(localhost|local|internal|lan|home|arpa)$/.test(name) ||
    name.split('.').some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
    /^(?:0x[0-9a-f]+|\d+)(?:\.(?:0x[0-9a-f]+|\d+))*$/.test(name)
  )
    throw new TargetError('unsafe_host')
  return name
}
export function targetUrl(input, method = 'GET') {
  if (typeof input !== 'string' || !input || input.length > 2048 || /[\x00-\x20\\#\x7f]/.test(input))
    throw new TargetError('unsafe_host')
  let url
  try {
    url = new URL(input)
  } catch {
    throw new TargetError('unsafe_host')
  }
  if (url.username || url.password || url.port === '0') throw new TargetError('unsafe_host')
  if (method === 'TCP') {
    if (url.protocol !== 'tcp:' || !url.port || (url.pathname && url.pathname !== '/') || url.search)
      throw new TargetError('unsafe_host')
  } else if (!['http:', 'https:'].includes(url.protocol)) throw new TargetError('unsafe_host')
  hostname(url.hostname)
  return url
}
async function resolveAll(name, signal) {
  const resolver = new Resolver({ timeout: 3000, tries: 2 })
  const stop = () => resolver.cancel()
  signal.addEventListener('abort', stop, { once: true })
  try {
    const families = await Promise.allSettled([resolver.resolve4(name), resolver.resolve6(name)])
    return families.flatMap((x) => (x.status === 'fulfilled' ? x.value.map((address) => ({ address })) : []))
  } finally {
    signal.removeEventListener('abort', stop)
  }
}
export async function pin(host, signal, lookup = resolveAll) {
  signal.throwIfAborted()
  const name = hostname(host)
  if (isIP(name)) return publicAddress(name)
  let addresses
  try {
    addresses = await lookup(name, signal)
  } catch {
    throw new TargetError('dns_error')
  }
  signal.throwIfAborted()
  if (!addresses?.length) throw new TargetError('dns_error')
  const valid = addresses.map((item) => publicAddress(item.address))
  return valid.find((x) => x.family === 4) ?? valid[0]
}
export function requestPinned({ url, destination, method, headers, body, signal, readBody = false }) {
  signal.throwIfAborted()
  const send = url.protocol === 'https:' ? https : http
  return new Promise((resolve, reject) => {
    const req = send(
      url,
      {
        signal,
        method,
        headers,
        agent: false,
        maxHeaderSize: 16384,
        autoSelectFamily: false,
        family: destination.family,
        lookup: (_name, _options, cb) => cb(null, destination.address, destination.family),
      },
      (res) => {
        const result = { status: res.statusCode, location: res.headers.location }
        if (!readBody) {
          res.destroy()
          resolve(result)
          return
        }
        const bytes = []
        let length = 0
        res.on('data', (chunk) => {
          length += chunk.length
          if (length > 16384) {
            res.destroy()
            reject(new TargetError('response_too_large'))
            return
          }
          bytes.push(chunk)
        })
        res.once('aborted', () => reject(new TargetError('network_error')))
        res.once('error', reject)
        res.once('end', () => resolve({ ...result, body: Buffer.concat(bytes).toString('utf8') }))
      },
    )
    req.once('upgrade', (_res, socket) => {
      socket.destroy()
      reject(new TargetError('network_error'))
    })
    req.once('error', reject)
    req.end(body)
  })
}
function connectPinned({ url, destination, signal }) {
  return new Promise((resolve, reject) => {
    const socket = connect({
      host: destination.address,
      port: Number(url.port),
      family: destination.family,
      signal,
    })
    socket.once('error', reject)
    socket.once('connect', () => {
      socket.destroy()
      resolve({ status: null })
    })
  })
}
export function classifyStatus(site, status) {
  if (site.method === 'TCP') return { ok: true, effective_reason: 'tcp_connect' }
  const normal = status >= site.expected_status_min && status <= site.expected_status_max
  const challenge =
    site.expected_status_min === 200 &&
    site.expected_status_max === 399 &&
    [401, 403, 405, 412, 429].includes(status)
  return {
    ok: normal || challenge,
    effective_reason: normal
      ? 'status_in_expected_range'
      : challenge
        ? 'reachable_challenge'
        : 'http_status_mismatch',
  }
}
export async function checkTarget(site, io = {}) {
  const started = performance.now()
  const duration = () => Math.round(performance.now() - started)
  const deadline = AbortSignal.timeout(site.timeout_sec * 1000)
  const signal = io.signal ? AbortSignal.any([deadline, io.signal]) : deadline
  try {
    const url = targetUrl(site.url, site.method)
    const destination = await pin(url.hostname, signal, io.lookup)
    const request = io.request ?? (site.method === 'TCP' ? connectPinned : requestPinned)
    const { status, location } = await request({
      url,
      destination,
      method: site.method,
      signal,
      headers: { 'User-Agent': 'Donson-Monitor/3.0', Accept: '*/*' },
    })
    // Measure the configured endpoint itself. A redirect never forwards the
    // request, and an unsafe Location is a failure even in the usual 2xx-3xx range.
    if (location && status >= 300 && status < 400) {
      try {
        // A fragment is never sent to the server. Validate the resolved network
        // destination exactly as before, including credentials and all DNS answers.
        const resolved = new URL(location, url)
        resolved.hash = ''
        const next = targetUrl(resolved.href)
        if (next.hostname !== url.hostname) await pin(next.hostname, signal, io.lookup)
      } catch {
        throw new TargetError('unsafe_redirect')
      }
    }
    return { ...classifyStatus(site, status), status_code: status, latency_ms: duration() }
  } catch (error) {
    if (io.signal?.aborted) throw io.signal.reason
    const code = String(error.code || '')
    const reason =
      deadline.aborted || code === 'ETIMEDOUT'
        ? 'timeout'
        : error instanceof TargetError
          ? error.message
          : /CERT|TLS|SSL|SELF_SIGNED|UNABLE_TO_VERIFY/.test(code)
            ? 'tls_error'
            : /^ECONN|^EHOST|^ENET/.test(code)
              ? 'connection'
              : 'network_error'
    return { ok: false, effective_reason: reason, status_code: null, latency_ms: duration() }
  }
}
