import worker, { runMonitorJobs } from '../worker/src/index.ts'
export { LiveDataDO, RateLimitDO } from '../worker/src/index.ts'

const mime = {
  js: 'text/javascript',
  css: 'text/css',
  html: 'text/html',
  svg: 'image/svg+xml',
  png: 'image/png',
  ico: 'image/x-icon',
  woff2: 'font/woff2',
  json: 'application/json',
  webmanifest: 'application/manifest+json',
}
const unavailable = () => new Response('Not found', { status: 404, headers: { 'Cache-Control': 'no-store' } })
async function asset(request, path, env) {
  if (!['GET', 'HEAD'].includes(request.method)) return unavailable()
  const filename = path === '/' || !path.split('/').pop().includes('.') ? '/index.html' : path
  const type = mime[filename.split('.').pop()]
  if (!type || !/^\/[a-zA-Z0-9_./-]+$/.test(filename) || filename.includes('..')) return unavailable()
  const showSnapshot = env.CANDIDATE_SNAPSHOT && filename === '/index.html'
  const accepts = !showSnapshot && /\bgzip\b/i.test(request.headers.get('Accept-Encoding') || '')
  let file = accepts ? await env.FILES.fetch('http://files' + filename + '.gz') : null
  const compressed = !!file?.ok
  if (!file?.ok) file = await env.FILES.fetch('http://files' + filename)
  if (!file.ok) return unavailable()
  const headers = new Headers({
    'Content-Type': type,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'same-origin',
    'X-Frame-Options': 'DENY',
    'Cache-Control': /^\/assets\/[^/]+-[a-zA-Z0-9_-]{8,}\./.test(filename)
      ? 'public, max-age=604800, immutable'
      : 'no-cache',
    'Content-Security-Policy':
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
  })
  headers.set('Vary', 'Accept-Encoding')
  if (showSnapshot) {
    headers.set('Cache-Control', 'no-store')
    headers.set('X-Monitor-Mode', 'candidate')
    headers.set(
      'Content-Security-Policy',
      headers.get('Content-Security-Policy').replace('blob: https:', 'blob:'),
    )
    headers.set('X-Robots-Tag', 'noindex, nofollow')
    const meta = '<meta name="monitor-snapshot" content="' + env.CANDIDATE_SNAPSHOT + '">'
    return new Response(
      request.method === 'HEAD' ? null : (await file.text()).replace('<head>', '<head>' + meta),
      { headers },
    )
  }
  if (compressed) headers.set('Content-Encoding', 'gzip')
  return new Response(request.method === 'HEAD' ? null : file.body, { headers, encodeBody: 'manual' })
}
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url)
    if (url.host !== new URL(env.SITE_ORIGIN).host) return unavailable()
    if (url.pathname === '/__ready')
      return new Response(null, {
        status: 204,
        headers: { 'X-Monitor-Ready': env.READY, 'Cache-Control': 'no-store' },
      })
    const snapshot = env.CANDIDATE_SNAPSHOT
    if (snapshot) {
      const readPath =
        /^\/api\/(?:public(?:\/bootstrap)?|clients|nodes|me|site-logo|setup\/status|version|task\/ping|websites(?:\/\d+(?:\/checks)?)?|records\/(?:load|gpu|ping(?:\/batch)?)|recent\/[\w-]+|theme\/(?:active\.css|assets\/[\w./-]+))$/
      if (url.pathname === '/api/preview') return unavailable()
      if (
        !['GET', 'HEAD'].includes(request.method) ||
        request.headers.has('Upgrade') ||
        (url.pathname.startsWith('/api/') && !readPath.test(url.pathname)) ||
        /^\/(?:__|agent\/|admin(?:\/|$)|login(?:\/|$)|db-init(?:\/|$))/.test(url.pathname)
      ) {
        return Response.json(
          { error: 'Candidate is read-only' },
          { status: 503, headers: { 'Cache-Control': 'no-store', 'X-Monitor-Mode': 'candidate' } },
        )
      }
      url.searchParams.delete('include_hidden')
    }
    if (
      env.LOCAL_JOBS_PAUSED &&
      /^(?:\/api\/admin\/(?:cron\/run|maintenance\/cleanup|test\/sendMessage|websites\/[^/]+\/check))\/?$/.test(
        url.pathname,
      )
    )
      return Response.json(
        { error: '维护期间此操作暂停' },
        { status: 503, headers: { 'Retry-After': '120', 'Cache-Control': 'no-store' } },
      )
    if (url.pathname === '/__tick') {
      if (env.LOCAL_JOBS_PAUSED) return unavailable()
      if (request.method !== 'POST' || request.headers.get('Authorization') !== 'Bearer ' + env.TICK_KEY)
        return unavailable()
      const ok = await runMonitorJobs(env)
      return new Response(null, { status: ok ? 204 : 503 })
    }
    if (url.pathname === '/api/preview') {
      if (!env.SANDBOX_LOGIN) return unavailable()
      if (request.method === 'GET')
        return Response.json({ preview: true }, { headers: { 'Cache-Control': 'no-store' } })
      if (
        request.method !== 'POST' ||
        request.headers.get('Origin') !== env.SITE_ORIGIN ||
        request.headers.get('X-Preview') !== 'local'
      )
        return unavailable()
      return worker.fetch(
        new Request(env.SITE_ORIGIN + '/api/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '127.0.0.1' },
          body: JSON.stringify({ username: 'preview', password: env.SANDBOX_LOGIN }),
        }),
        env,
        ctx,
      )
    }
    if (url.pathname.startsWith('/api/setup/database/') || url.pathname.startsWith('/api/admin/recovery'))
      return unavailable()
    if (!url.pathname.startsWith('/api/') && !url.pathname.startsWith('/agent/') && url.pathname !== '/ping')
      return asset(request, url.pathname, env)
    const headers = new Headers(request.headers)
    for (const n of ['Forwarded', 'X-Forwarded-For', 'X-Real-IP', 'X-Forwarded-Proto', 'True-Client-IP'])
      headers.delete(n)
    if (!env.SITE_ORIGIN.startsWith('https:')) headers.set('CF-Connecting-IP', '127.0.0.1')
    if (snapshot) {
      headers.delete('Cookie')
      headers.delete('Authorization')
    }
    const target = env.SITE_ORIGIN + url.pathname + url.search
    const req = new Request(target, new Request(request, { headers }))
    const response = await worker.fetch(req, env, ctx)
    if (snapshot && response.ok && url.pathname === '/api/public/bootstrap') {
      const body = await response.json()
      const records = await env.LOCAL_RPC.fetch('http://local.invalid/rest/v1/rpc/cfm_candidate_samples', {
        method: 'POST',
        headers: { apikey: env.SUPABASE_SECRET_KEY },
        body: '{}',
      })
      if (!records.ok) return unavailable()
      const samples = await records.json()
      const visible = new Set(body.clients.map((c) => c.uuid))
      const candidate_samples = Object.fromEntries(Object.entries(samples).filter(([id]) => visible.has(id)))
      return Response.json(
        { ...body, candidate_snapshot: snapshot, candidate_samples },
        { headers: { 'Cache-Control': 'no-store', 'X-Monitor-Mode': 'candidate' } },
      )
    }
    if (url.pathname === '/api/setup/status' && response.ok) {
      const state = await response.json()
      return Response.json(
        { ...state, provider: 'local-postgresql' },
        { headers: { 'Cache-Control': 'no-store' } },
      )
    }
    return response
  },
}
