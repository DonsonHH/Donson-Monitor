import { randomBytes, timingSafeEqual } from 'node:crypto'
import { problem } from '../http.mjs'

export const token = () => randomBytes(32).toString('base64url')
const lifetime = 7 * 24 * 3600
const verificationMs = 300_000
export const expired = () => problem(401, 'unauthorized', '登录已过期，请重新登录')

function cookie(req, name) {
  const values = (req.headers.cookie || '')
    .split(';')
    .map((v) => v.trim())
    .filter((v) => v.startsWith(name + '='))
  const value = values.length === 1 && values[0].slice(name.length + 1)
  return value && /^[\w-]{43}$/.test(value) ? value : null
}
function validCsrf(req, csrf) {
  const header = req.headers['x-csrf-token']
  return (
    /^[\w-]{43}$/.test(header || '') &&
    cookie(req, 'dm_csrf') === header &&
    timingSafeEqual(Buffer.from(header), Buffer.from(csrf))
  )
}

export function sessions(s) {
  // Actors passed to viewers cannot accidentally serialize a session token or credential.
  const active = new Map(),
    sessionsByActor = new WeakMap()
  const attributes = `; Path=/; SameSite=Strict${s.origin.startsWith('https:') ? '; Secure' : ''}`
  function writeCookies(ctx, id, csrf, expires = 0) {
    const ttl = Math.max(0, Math.ceil((expires - Date.now()) / 1000))
    ctx.res.setHeader('Set-Cookie', [
      `dm_session=${id}; Max-Age=${ttl}; HttpOnly${attributes}`,
      `dm_csrf=${csrf}; Max-Age=${ttl}${attributes}`,
    ])
  }
  function current(session) {
    return session && active.get(session.id) === session && session.expires > Date.now()
  }
  function prune() {
    for (const [id, session] of active) if (!current(session)) active.delete(id)
  }
  function byRequest(ctx) {
    const session = active.get(cookie(ctx.req, 'dm_session'))
    return current(session) ? session : null
  }
  function get(user) {
    const session = sessionsByActor.get(user)
    if (!current(session)) throw expired()
    return session
  }
  async function read(session) {
    if (!current(session)) return null
    const { uuid, username, session_version } = session.actor
    const {
      rows: [row],
    } = await s.pool.query(
      `select totp_enabled_at is not null as enabled,
        jsonb_array_length(recovery_code_hashes) as remaining from public.users
        where uuid=$1 and username=$2 and session_version=$3`,
      [uuid, username, session_version],
    )
    if (!row) active.delete(session.id)
    return row && current(session) ? row : null
  }
  async function revalidate(user) {
    return !!(await read(sessionsByActor.get(user)))
  }
  function requireVerified(user) {
    if (get(user).verifiedUntil <= Date.now()) throw problem(403, 'step_up_required', '请先再次验证身份')
  }
  async function authorize(ctx, permission) {
    const session = byRequest(ctx)
    if (!session) throw expired()
    if (ctx.req.method !== 'GET' && !validCsrf(ctx.req, session.csrf))
      throw problem(403, 'csrf_invalid', '页面已过期，请刷新后再试')
    if (!(await read(session))) throw expired()
    if (permission === 'sensitive') requireVerified(session.actor)
    return session.actor
  }
  function describe(session, row) {
    return {
      authenticated: true,
      username: session.actor.username,
      publicOrigin: s.origin,
      csrf: session.csrf,
      mfa: row.enabled,
      recoveryRemaining: row.remaining,
      expiresAt: new Date(session.expires).toISOString(),
      verifiedUntil: new Date(session.verifiedUntil).toISOString(),
    }
  }
  async function status(ctx) {
    const session = byRequest(ctx),
      row = await read(session)
    return row ? describe(session, row) : { authenticated: false }
  }
  async function refresh(user) {
    const session = get(user),
      row = await read(session)
    if (!row) throw expired()
    session.verifiedUntil = Math.min(session.expires, Date.now() + verificationMs)
    return describe(session, row)
  }
  async function issue(ctx, row, previous) {
    const old = byRequest(ctx)
    if (old) {
      active.delete(old.id)
      await s.fleet?.revoke?.(old.actor.uuid, old.actor)
    }
    const { uuid, username, session_version } = row
    const actor = Object.freeze({ uuid, username, session_version })
    const session = {
      actor,
      id: token(),
      csrf: token(),
      expires: previous?.expires ?? Date.now() + lifetime * 1000,
      verifiedUntil: previous?.verifiedUntil ?? Date.now() + verificationMs,
    }
    prune()
    if (active.size >= 512) active.delete(active.keys().next().value)
    active.set(session.id, session)
    sessionsByActor.set(actor, session)
    writeCookies(ctx, session.id, session.csrf, session.expires)
    return describe(session, { enabled: !!row.totp_enabled_at, remaining: row.recovery_code_hashes.length })
  }
  async function replace(ctx, row) {
    // A new cookie revokes old tokens but does not extend the original proof of identity.
    const previous = sessionsByActor.get(ctx.user)
    for (const [id, session] of active)
      if (session.actor.uuid === row.uuid && session.actor.session_version < row.session_version)
        active.delete(id)
    await s.fleet?.revoke?.(row.uuid)
    return issue(ctx, row, previous)
  }
  async function logout(ctx) {
    const session = byRequest(ctx)
    if (session) {
      if (!validCsrf(ctx.req, session.csrf)) throw problem(403, 'csrf_invalid', '请刷新后重新退出')
      active.delete(session.id)
      ctx.user = session.actor
      writeCookies(ctx, '', '')
      await s.fleet?.revoke?.(ctx.user.uuid, ctx.user)
      await s.audit(ctx, 'logout')
    }
    return { authenticated: false }
  }
  return {
    authorize,
    revalidate,
    get,
    status,
    issue,
    replace,
    refresh,
    requireVerified,
    logout,
    close: () => active.clear(),
  }
}
