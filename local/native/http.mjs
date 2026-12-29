import { isIP } from 'node:net'
import { STATUS_CODES } from 'node:http'
import { promisify } from 'node:util'
import { gzip } from 'node:zlib'

const compress = promisify(gzip)
const allowed = new Set(['public', 'agent', 'session', 'sensitive', 'auth'])
const methods = new Set(['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'WS'])
const maxJSON = 512 * 1024

class HttpProblem extends Error {
  constructor(status, code, message) {
    super(message || code)
    this.status = status
    this.code = code
  }
}
export const problem = (status, code, message) => new HttpProblem(status, code, message)
export function failure(error) {
  if (error instanceof HttpProblem) return error
  // Database and transport errors may contain private URLs, SQL parameters or credentials.
  console.error('Unexpected request failure', error instanceof TypeError ? 'TypeError' : 'Error')
  return problem(500, 'internal_error', '暂时无法完成请求，请稍后重试')
}

export function limiter(capacity = 16384) {
  const buckets = new Map()
  let nextSweep = 0
  return (key, maxHits, windowMs) => {
    const now = performance.now()
    const hit = buckets.get(key)
    if (hit && hit.until > now) return ++hit.count <= maxHits
    if (!hit && buckets.size >= capacity) {
      if (now < nextSweep) return false
      nextSweep = now + 1000
      for (const [token, entry] of buckets) if (entry.until <= now) buckets.delete(token)
      if (buckets.size >= capacity) return false
    }
    buckets.set(key, { count: 1, until: now + windowMs })
    return true
  }
}

export function headers(res, origin) {
  res.setHeader('Cache-Control', 'private, no-store')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Referrer-Policy', 'no-referrer')
  res.setHeader('X-Frame-Options', 'DENY')
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()')
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      "base-uri 'none'",
      "frame-ancestors 'none'",
      "object-src 'none'",
      "form-action 'self'",
      "script-src 'self'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob:",
      `connect-src 'self' ${origin.replace(/^http/, 'ws')}`,
      "worker-src 'self' blob:",
    ].join('; '),
  )
}

export function accepts(req, encoding) {
  return (req.headers['accept-encoding'] || '').split(',').some((entry) => {
    const [name, quality] = entry
      .trim()
      .toLowerCase()
      .split(/\s*;\s*q=/)
    return name === encoding && (quality === undefined || Number(quality) > 0)
  })
}

export async function json(req, res, payload) {
  if (res.writableEnded || res.destroyed) return
  const raw = Buffer.from(JSON.stringify(payload ?? null))
  const zip = raw.length > 1500 && res.statusCode === 200 && accepts(req, 'gzip')
  const bytes = zip ? await compress(raw, { level: 3 }) : raw
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Vary', 'Accept-Encoding')
  if (zip) res.setHeader('Content-Encoding', 'gzip')
  res.setHeader('Content-Length', bytes.length)
  res.end(bytes)
}

async function readBody(req, max) {
  if (!req.headers['transfer-encoding'] && !Number(req.headers['content-length'])) return {}
  if (Number(req.headers['content-length']) > max) throw problem(413, 'body_too_large', '请求内容过长')
  if (
    req.headers['content-encoding'] ||
    !/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')
  )
    throw problem(415, 'json_required', '请使用 JSON 请求')
  const parts = []
  let bytes = 0
  for await (const part of req.iterator({ destroyOnReturn: false })) {
    if ((bytes += part.length) > max) throw problem(413, 'body_too_large', '请求内容过长')
    parts.push(part)
  }
  try {
    const input = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts)))
    if (input && typeof input === 'object' && !Array.isArray(input)) return input
  } catch {}
  throw problem(400, 'invalid_json', '需要有效的 JSON 对象')
}

export function rejectSocket(socket, error) {
  const status = failure(error).status
  if (!socket.destroyed)
    socket.end(
      `HTTP/1.1 ${status} ${STATUS_CODES[status] || 'Error'}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
    )
}

function parsePath(raw, base) {
  if (!raw?.startsWith('/') || raw.startsWith('//') || raw.includes('\\') || raw.includes('#'))
    throw problem(400, 'invalid_path')
  const url = new URL(raw, base)
  if (url.origin !== base || url.pathname !== raw.split('?')[0]) throw problem(400, 'invalid_path')
  return url
}

export function router(s) {
  const routes = new Map()
  function route(method, path, permission, handler) {
    if (
      !methods.has(method) ||
      !allowed.has(permission) ||
      !path.startsWith('/api/') ||
      typeof handler !== 'function'
    )
      throw Error('Invalid route definition')
    const segments = path.split('/')
    const params = segments.flatMap((key, i) => (key.startsWith(':') ? [[i, key.slice(1)]] : []))
    const pattern = segments.map((key) => (key.startsWith(':') ? ':' : key)).join('/')
    const key = method + segments.length
    const list = routes.get(key) || []
    if (list.some((r) => r.pattern === pattern)) throw Error(`Duplicate route ${method} ${path}`)
    list.push({ path, segments, pattern, params, permission, handler })
    list.sort((a, b) => a.params.length - b.params.length)
    routes.set(key, list)
  }
  async function dispatch(req, res, entry, socket = false) {
    // Only the accepting server selects the audience. Both peers can be loopback proxies.
    const { origin: source, access, staticFile } = entry
    const host = new URL(source).host
    if (req.headers.host?.toLowerCase() !== host || req.headersDistinct.host?.length !== 1)
      throw problem(404, 'not_found')
    const url = parsePath(req.url, source)
    const method = socket ? 'WS' : req.method
    const proxyIp =
      access === 'public' && source.startsWith('https:') ? req.headers['cf-connecting-ip'] : null
    const ip = proxyIp && isIP(proxyIp) ? proxyIp : req.socket.remoteAddress
    if (!url.pathname.startsWith('/api/')) {
      if (socket || !['GET', 'HEAD'].includes(method)) throw problem(404, 'not_found')
      await staticFile(req, res, url.pathname)
      return
    }
    const parts = url.pathname.split('/')
    const found = routes
      .get(method + parts.length)
      ?.find((r) => r.segments.every((p, i) => (p.startsWith(':') ? parts[i] !== '' : p === parts[i])))
    if (!found) throw problem(404, 'not_found', '未找到此接口')
    const { permission, handler } = found
    if (s.snapshot && (socket || method !== 'GET' || permission !== 'public'))
      throw problem(423, 'read_only', '快照仅供查看')
    if (access === 'public' && permission !== 'public' && permission !== 'agent')
      throw problem(404, 'not_found')
    if (access === 'console' && permission === 'agent') throw problem(404, 'not_found')
    const origin = req.headers.origin
    if (
      (origin !== undefined && origin !== source) ||
      (method !== 'GET' && !origin && permission !== 'agent')
    )
      throw problem(403, 'bad_origin', '请求来源与本站不符')
    if (req.headers['sec-fetch-site'] === 'cross-site' && permission !== 'public')
      throw problem(403, 'cross_site')
    if (
      !s.limit(
        `${access}:${socket ? 'upgrade' : 'http'}:${permission}:${ip}`,
        permission === 'agent' ? 1800 : socket ? 60 : 360,
        60000,
      )
    ) {
      res?.setHeader('Retry-After', '60')
      throw problem(429, 'rate_limited', '操作频繁，请稍后再试')
    }
    const params = Object.create(null)
    for (const [i, name] of found.params) {
      try {
        params[name] = decodeURIComponent(parts[i])
      } catch {
        throw problem(400, 'invalid_path')
      }
      if (/[/\\\x00-\x1f]/.test(params[name]) || params[name].length > 180) throw problem(400, 'invalid_path')
    }
    const ctx = { req, res, params, url, ip, user: null, body: {} }
    if (method !== 'GET' && !socket)
      ctx.body = await readBody(req, permission === 'agent' ? 2 ** 20 : maxJSON)
    if (permission === 'session' || permission === 'sensitive') {
      ctx.user = await s.identity.authorize(ctx, permission)
      if (!ctx.user) throw problem(401, 'unauthorized', '请先登录')
    }
    const result = await handler(ctx)
    if (socket) return result
    await json(req, res, result)
  }
  return { route, socket: (path, permission, handler) => route('WS', path, permission, handler), dispatch }
}
