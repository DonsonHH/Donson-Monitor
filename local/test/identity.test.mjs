import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { scratch, freePort } from '../scratch.mjs'
import { initialize } from '../db.mjs'
import { connect } from '../config.mjs'
import { seed } from '../fixtures.mjs'
import { serve } from '../native/serve.mjs'
import { createIdentity } from '../native/identity/index.mjs'
import { totpCode } from '../native/identity/mfa.mjs'

// Every scenario uses the application role on a new, disposable, synthetic database.
const key = () => randomBytes(32).toString('hex')
const rolePassword = key()
let cluster,
  createRole = true
before(async () => {
  cluster = await scratch()
})
after(async () => {
  await cluster?.close()
})
async function lab(t, name, extra = {}) {
  const db = await cluster.create(`monitor_${name}`)
  await initialize(db, createRole ? rolePassword : undefined)
  createRole = false
  const pool = connect({ ...db.options, user: 'cf_monitor_worker', password: rolePassword })
  const { password } = await seed(db)
  const jwt = key(),
    port = await freePort(),
    origin = `http://127.0.0.1:${port}`
  let app
  t.after(async () => {
    await app?.close()
    await pool.end()
  })
  async function restart() {
    await app?.close()
    app = await serve({
      pool,
      jwt,
      port,
      origin,
      dir: join(cluster.dir, name),
      sandbox: true,
      modules: { identity: createIdentity },
      ...extra,
    })
  }
  await restart()
  function request(path, { method, data, headers, session } = {}) {
    return fetch(origin + '/api/' + path, {
      method: method || (data ? 'POST' : 'GET'),
      headers: { Origin: origin, 'Content-Type': 'application/json', ...session?.headers, ...headers },
      body: data ? JSON.stringify(data) : undefined,
    })
  }
  async function asSession(res) {
    assert.equal(res.status, 200)
    const state = await res.json()
    assert.equal(state.authenticated, true)
    const cookie = res.headers
      .getSetCookie()
      .map((x) => x.split(';')[0])
      .join('; ')
    return { ...state, headers: { Cookie: cookie, 'X-CSRF-Token': state.csrf } }
  }
  const login = (overrides) => request('login', { data: { username: 'preview', password, ...overrides } })
  return { request, login, password, asSession, restart, db, jwt }
}

test('existing password logs in, its session is bound to one CSRF token and logout revokes only that device', async (t) => {
  const { request, login, asSession } = await lab(t, 'access')
  assert.deepEqual(await (await request('session')).json(), { authenticated: false })
  assert.equal((await request('admin/audit')).status, 401)
  const bad = await login({ password: 'wrong' })
  assert.equal(bad.status, 401)
  assert.equal(bad.headers.getSetCookie().length, 0)
  const initial = await login()
  const cookies = initial.headers.getSetCookie()
  assert.match(
    cookies.find((c) => c.startsWith('dm_session=')),
    /HttpOnly/i,
  )
  assert.match(
    cookies.find((c) => c.startsWith('dm_session=')),
    /SameSite=Strict/i,
  )
  const session = await asSession(initial)
  assert.equal(session.username, 'preview')
  assert.equal(session.mfa, false)
  assert.match(session.csrf, /^[A-Za-z0-9_-]{43}$/)
  const other = await asSession(await login())
  const state = await (await request('session', { session })).json()
  assert.equal(state.authenticated, true)
  assert.equal(state.csrf, session.csrf)
  assert.deepEqual(Object.keys(state).sort(), [
    'authenticated',
    'csrf',
    'expiresAt',
    'mfa',
    'publicOrigin',
    'recoveryRemaining',
    'username',
    'verifiedUntil',
  ])
  const mixed = {
    Cookie: session.headers.Cookie.replace(session.csrf, other.csrf),
    'X-CSRF-Token': other.csrf,
  }
  assert.equal((await request('logout', { headers: mixed, data: {} })).status, 403)
  assert.equal(
    (await request('logout', { headers: { Cookie: session.headers.Cookie }, data: {} })).status,
    403,
  )
  assert.equal((await request('logout', { session, data: {} })).status, 200)
  assert.deepEqual(await (await request('session', { session })).json(), { authenticated: false })
  assert.equal((await (await request('session', { session: other })).json()).authenticated, true)
})

test('concurrent failures lock the source across server restarts without revealing account existence', async (t) => {
  const { login, restart } = await lab(t, 'throttle')
  const attempts = await Promise.all(
    Array.from({ length: 7 }, (_, i) =>
      login({
        username: i % 2 ? 'missing' : 'preview',
        password: 'incorrect',
      }),
    ),
  )
  const failed = attempts.filter((r) => r.status === 401)
  assert.equal(failed.length, 5)
  const errors = await Promise.all(failed.map((r) => r.json()))
  assert.ok(errors.every((e) => e.error === 'invalid_credentials' && e.message === errors[0].message))
  assert.equal(attempts.filter((r) => r.status === 429).length, 2)
  await restart()
  const locked = await login()
  assert.equal(locked.status, 429)
  assert.ok(Number(locked.headers.get('retry-after')) > 0)
})

test('account changes require the current password, rotate every session and keep a paged audit trail', async (t) => {
  const { request, login, password, asSession } = await lab(t, 'owner')
  const first = await asSession(await login())
  const second = await asSession(await login())
  const edit = (data) => request('admin/account', { data, session: first })
  assert.equal((await edit({ username: 'owner', password: 'wrong' })).status, 400)
  assert.equal((await edit({ newPassword: 'short', password })).status, 400)
  const newPassword = key()
  const current = await asSession(await edit({ username: 'owner', newPassword, password }))
  assert.notEqual(current.csrf, first.csrf)
  for (const session of [first, second]) {
    assert.equal((await request('admin/audit', { session })).status, 401)
  }
  assert.equal((await login()).status, 401)
  assert.equal((await login({ username: 'owner' })).status, 401)
  const third = await asSession(await login({ username: 'owner', password: newPassword }))
  const fresh = await asSession(await request('admin/account/revoke', { session: current, data: {} }))
  assert.equal((await request('admin/audit', { session: third })).status, 401)
  const logs = (query) => request('admin/audit?' + query, { session: fresh })
  const top = await (await logs('limit=2')).json()
  assert.equal(top.entries.length, 2)
  assert.equal(top.entries[0].action, 'sessions_revoked')
  const older = await (await logs(`before=${top.next}&limit=30`)).json()
  assert.ok(older.entries.every((r) => BigInt(r.id) < BigInt(top.entries[1].id)))
  assert.equal(older.next, null)
  const changes = await (await logs('action=account_changed')).json()
  assert.equal(changes.entries.length, 1)
  const serialized = JSON.stringify({ top, older, changes })
  for (const secret of [password, newPassword, first.csrf, 'wrong', 'pbkdf2_sha256'])
    assert.equal(serialized.includes(secret), false)
  assert.equal((await logs('before=12xyz')).status, 400)
})

test('MFA setup matches a single session; login and recovery are one-time and step-up expires', async (t) => {
  const { request, login, password, asSession } = await lab(t, 'mfa')
  const owner = await asSession(await login()),
    other = await asSession(await login())
  const mfa = (action, session, data = {}) => request('admin/account/mfa/' + action, { data, session })
  assert.equal((await mfa('setup', owner, { password: 'not-the-password' })).status, 400)
  const setup = await (await mfa('setup', owner, { password })).json()
  const uri = new URL(setup.uri)
  assert.equal(uri.protocol, 'otpauth:')
  assert.equal(uri.searchParams.get('secret'), setup.secret)
  assert.equal(uri.searchParams.get('issuer'), 'Donson Monitor')
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const step = Math.floor(Date.now() / 30_000)
  const enrollment = { setup_token: setup.setup_token, code: totpCode(setup.secret, step - 1) }
  assert.equal((await mfa('enable', other, enrollment)).status, 400)
  const enrolled = await asSession(await mfa('enable', owner, enrollment))
  assert.equal(enrolled.mfa, true)
  assert.equal(enrolled.recoveryCodes.length, 8)
  assert.equal((await request('admin/audit', { session: other })).status, 401)
  const switchUser = async () => {
    const start = await login()
    assert.equal(start.headers.getSetCookie().length, 0)
    const result = await start.json()
    assert.deepEqual(Object.keys(result).sort(), ['challenge', 'mfa_required'])
    assert.equal(result.mfa_required, true)
    return result.challenge
  }
  const complete = (challenge, code) => request('login/mfa', { data: { challenge, code } })
  const challenge = await switchUser()
  const code = totpCode(setup.secret, step)
  assert.equal((await complete(challenge, enrollment.code)).status, 400)
  const signed = await asSession(await complete(challenge, code))
  assert.equal(signed.recoveryRemaining, 8)
  assert.equal((await complete(challenge, enrolled.recoveryCodes[0])).status, 401)
  const a = await switchUser(),
    b = await switchUser()
  const replies = await Promise.all([
    complete(a, enrolled.recoveryCodes[0]),
    complete(b, enrolled.recoveryCodes[0]),
  ])
  assert.deepEqual(replies.map((r) => r.status).sort(), [200, 400])
  const recovered = await asSession(replies.find((r) => r.ok))
  assert.equal(recovered.recoveryRemaining, 7)
  const oldChallenge = await switchUser()
  t.mock.timers.tick(301_000)
  assert.equal((await complete(oldChallenge, enrolled.recoveryCodes[1])).status, 401)
  const denied = await mfa('disable', recovered)
  assert.equal(denied.status, 403)
  assert.equal((await denied.json()).error, 'step_up_required')
  const verify = (data) => request('admin/account/verify', { session: recovered, data })
  assert.equal((await verify({ password })).status, 400)
  assert.equal((await verify({ password, code: enrolled.recoveryCodes[0] })).status, 400)
  const verified = await (await verify({ password, code: enrolled.recoveryCodes[1] })).json()
  assert.equal(verified.recoveryRemaining, 6)
  const renewed = await asSession(await mfa('recovery-codes', recovered))
  assert.equal(renewed.recoveryRemaining, 8)
  assert.notDeepEqual(renewed.recoveryCodes, enrolled.recoveryCodes)
  assert.equal((await complete(await switchUser(), enrolled.recoveryCodes[2])).status, 400)
  const state = await (await request('session', { session: renewed })).text()
  const audit = await (await request('admin/audit', { session: renewed })).text()
  for (const secret of [
    setup.secret,
    setup.setup_token,
    challenge,
    ...enrolled.recoveryCodes,
    ...renewed.recoveryCodes,
  ])
    assert.equal((state + audit).includes(secret), false)
  const unbound = await asSession(await mfa('disable', renewed))
  assert.equal(unbound.mfa, false)
  assert.equal(unbound.recoveryRemaining, 0)
  assert.equal((await asSession(await login())).mfa, false)
})

test('settings are revision guarded, validated and redacted at every read boundary', async (t) => {
  const { request, login, asSession, db } = await lab(t, 'preferences')
  const session = await asSession(await login())
  const get = async (path = 'admin/settings') => (await request(path, { session })).json()
  const patch = (revision, values, clear) =>
    request('admin/settings', { session, method: 'PATCH', data: { revision, values, clear } })
  const initial = await get()
  assert.equal(initial.values.site_title, 'Donson Monitor')
  const persisted = await db.query("select value from settings where key='notification_method'")
  assert.equal(initial.values.notification_method, persisted.rows[0]?.value ?? 'none')
  assert.equal(initial.configured.telegram_bot_token, false)
  assert.equal(initial.channelReady, false)
  for (const values of [
    { site_title: '' },
    { record_preserve_time: 0 },
    { record_enabled: 'yes' },
    { custom_head: '<html>' },
    { live_poll_idle_interval_sec: 59 },
    { offline_confirm_rounds: 11 },
    { audit_log_preserve_time: '24.5' },
    { notification_method: 'telegram' },
    { email_smtp_recipients: 'a@b.net\r\nBcc:invalid' },
    { email_smtp_host: '127.0.0.1' },
    { webhook_url: 'https://[::1]/' },
    { webhook_url: 'https://{{title}}.example.org/' },
    { webhook_url: 'http://example.org/' },
    { webhook_url: 'https://user:pw@example.org/' },
    { webhook_headers_json: '{"Host":"example.org"}' },
    { webhook_headers_json: JSON.stringify({ 'x-name': 'one\rtwo' }) },
    { webhook_headers_json: '{"__proto__":"oops"}' },
  ]) {
    assert.equal((await patch(initial.revision, values)).status, 400, Object.keys(values).join(','))
  }
  const secrets = {
    email_smtp_username: 'private-user',
    email_smtp_password: key(),
    email_smtp_from_address: 'sender@example.org',
    email_smtp_recipients: 'target@example.org',
    telegram_bot_token: '123456:' + key(),
    telegram_chat_id: '-123456789',
    webhook_url: 'https://example.org/' + key(),
    webhook_username: 'private-hook',
    webhook_password: key(),
    webhook_secret: key(),
    webhook_headers_json: JSON.stringify({ 'X-Signed': key() }),
    webhook_body_template: JSON.stringify({ message: 'private-template' }),
  }
  const accepted = await patch(initial.revision, {
    ...secrets,
    site_title: 'Cloud garden',
    notification_method: 'telegram',
    email_smtp_host: 'mail.example.org',
    record_preserve_time: 48,
    offline_confirm_rounds: 4,
    record_enabled: false,
  })
  assert.equal(accepted.status, 200)
  const state = await accepted.json()
  assert.equal(state.channelReady, true)
  assert.equal(state.values.site_title, 'Cloud garden')
  assert.equal(state.values.record_enabled, 'false')
  assert.equal(state.values.record_preserve_time, '48')
  assert.notEqual(state.revision, initial.revision)
  assert.deepEqual(await get('admin/settings?scope=notification'), state)
  const display = await get('public/settings')
  assert.deepEqual(Object.keys(display).sort(), ['site_description', 'site_subtitle', 'site_title'])
  assert.equal(display.site_title, 'Cloud garden')
  await db.query(`insert into audit_logs(action,detail) values('website_add',$1)`, [
    'added ' + secrets.webhook_url,
  ])
  const logs = await get('admin/audit')
  for (const [field, value] of Object.entries(secrets)) {
    assert.equal(state.configured[field], true)
    assert.equal(field in state.values, false)
    assert.ok(!JSON.stringify([state, display, logs]).includes(value), field)
  }
  assert.equal((await patch(initial.revision, { site_title: 'Oops' })).status, 409)
  assert.equal((await patch(state.revision, { email_smtp_host: 'new.example.org' })).status, 400)
  assert.equal((await patch(state.revision, { webhook_url: 'https://different.example.org/' })).status, 400)
  const noChange = await (await patch(state.revision, { telegram_bot_token: '' })).json()
  assert.equal(noChange.revision, state.revision)
  const cleared = await (
    await patch(state.revision, { notification_method: 'none' }, ['telegram_bot_token'])
  ).json()
  assert.equal(cleared.channelReady, false)
  assert.equal(cleared.configured.telegram_bot_token, false)
  assert.equal(cleared.configured.telegram_chat_id, true)
  const race = await Promise.all(
    ['first', 'second'].map((site_title) => patch(cleared.revision, { site_title })),
  )
  assert.deepEqual(race.map((r) => r.status).sort(), [200, 409])
})

test('committed preferences survive a failed live refresh and retry without a second write', async (t) => {
  let attempts = 0
  const { request, login, asSession, db } = await lab(t, 'refresh', {
    modules: {
      identity: createIdentity,
      fleet: () => ({
        invalidate() {
          if (++attempts === 1) throw Error('temporary database failure')
        },
      }),
    },
  })
  const session = await asSession(await login())
  const read = async () => (await request('admin/settings', { session })).json()
  const { revision } = await read()
  const res = await request('admin/settings', {
    session,
    method: 'PATCH',
    data: { revision, values: { site_title: 'Committed once' } },
  })
  assert.equal(res.status, 200)
  const saved = await res.json()
  assert.equal(saved.values.site_title, 'Committed once')
  assert.notEqual(saved.revision, revision)
  assert.equal((await read()).revision, saved.revision)
  for (let i = 0; i < 60 && attempts < 2; i++) await new Promise((resolve) => setTimeout(resolve, 50))
  assert.equal(attempts, 2)
  assert.equal((await db.query("select 1 from audit_logs where action='settings_changed'")).rowCount, 1)
})

test('system diagnostics are admin-only, return measured resource usage and clear on restart', async (t) => {
  const { request, login, asSession, restart, password, jwt } = await lab(t, 'resources')
  const session = await asSession(await login())
  assert.equal((await request('admin/system')).status, 401)
  const res = await request('admin/system', { session })
  assert.equal(res.status, 200)
  assert.match(res.headers.get('cache-control'), /no-store/)
  const info = await res.json()
  assert.match(info.version, /^\d+\.\d+\.\d+$/)
  assert.ok(info.uptime >= 0 && info.cpuSeconds > 0 && info.memory.rss >= info.memory.heap)
  assert.ok(info.database.bytes >= info.database.historyBytes && info.database.historyBytes > 0)
  assert.match(info.database.version, /^\d+\.\d+/)
  assert.ok(!info.schedule && !info.checks && !info.fleet)
  for (const hidden of [password, jwt, cluster.dir, 'monitor_resources', 'cf_monitor_worker'])
    assert.ok(!JSON.stringify(info).includes(hidden))
  await restart()
  assert.equal((await request('admin/system', { session })).status, 401)
})

test('a subsequent login with the original cookie retires that device and never reuses its CSRF token', async (t) => {
  const { request, login, asSession, password } = await lab(t, 'replace')
  const session = await asSession(await login())
  const res = await request('login', { session, data: { username: 'preview', password } })
  const replacement = await asSession(res)
  assert.notEqual(replacement.csrf, session.csrf)
  assert.equal((await request('admin/system', { session })).status, 401)
  assert.equal((await request('admin/system', { session: replacement })).status, 200)
  assert.equal(
    (
      await request('admin/system', {
        headers: { Cookie: replacement.headers.Cookie + '; ' + session.headers.Cookie },
      })
    ).status,
    401,
  )
})

test('clearing a destination cannot transfer retained credentials to a different provider later', async (t) => {
  const { request, login, asSession } = await lab(t, 'destinations')
  const session = await asSession(await login())
  const initial = await (await request('admin/settings', { session })).json()
  const patch = (revision, values, clear) =>
    request('admin/settings', { session, method: 'PATCH', data: { revision, values, clear } })
  const state = await (
    await patch(initial.revision, { webhook_url: 'https://first.example.org/hook', webhook_secret: key() })
  ).json()
  const disabled = await (await patch(state.revision, {}, ['webhook_url'])).json()
  assert.equal(disabled.configured.webhook_url, false)
  assert.equal(disabled.configured.webhook_secret, true)
  assert.equal((await patch(disabled.revision, { webhook_url: 'https://next.example.org/' })).status, 400)
  assert.equal(
    (await patch(disabled.revision, { webhook_url: 'https://next.example.org/' }, ['webhook_secret'])).status,
    200,
  )
})

test('rotating a session cannot prolong sensitive access without fresh proof', async (t) => {
  const { request, login, asSession, password } = await lab(t, 'rotation')
  const first = await asSession(await login())
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  t.mock.timers.tick(240_000)
  const rotated = await asSession(await request('admin/account/revoke', { session: first, data: {} }))
  assert.equal(rotated.verifiedUntil, first.verifiedUntil)
  assert.equal(rotated.expiresAt, first.expiresAt)
  t.mock.timers.tick(61_000)
  const action = () => request('admin/account/revoke', { session: rotated, data: {} })
  assert.equal((await action()).status, 403)
  assert.equal((await request('admin/account/verify', { session: rotated, data: { password } })).status, 200)
  const current = await asSession(await action())
  t.mock.timers.tick(7 * 86400 * 1000)
  assert.equal((await request('admin/system', { session: current })).status, 401)
})
