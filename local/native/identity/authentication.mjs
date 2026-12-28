import { problem } from '../http.mjs'
import { token } from './sessions.mjs'
import { verifyPassword } from './password.mjs'
import {
  newAuthenticator,
  validStep,
  encryptTotpSecret,
  decryptTotpSecret,
  hashRecoveryCode,
  generateRecoveryCodes,
} from './mfa.mjs'

const staleSetup = () => problem(400, 'setup_expired', '绑定已过期，请重新开始')
const staleChallenge = () => problem(401, 'challenge_expired', '验证已过期，请重新登录')
const required = () => problem(409, 'mfa_inactive', '请先启用双重验证')
const checkCode = (input) => (typeof input === 'string' && input.length <= 64 ? input.trim() : '')

// Both second factors use conditional writes. Two simultaneous requests may inspect
// the same value, but only one can consume it, even with different challenges.
async function consume(pool, env, user, input) {
  const { uuid, session_version, totp_secret_enc } = user
  if (!totp_secret_enc) return null
  const code = checkCode(input)
  const identity = [uuid, session_version, totp_secret_enc]
  if (/^\d{6}$/.test(code)) {
    const secret = await decryptTotpSecret(totp_secret_enc, uuid, env)
    const step = validStep(secret, code, Number(user.totp_last_used_step))
    if (step === null) return null
    const { rows } = await pool.query(
      `update public.users set totp_last_used_step=$4
      where uuid=$1 and session_version=$2 and totp_secret_enc=$3 and totp_last_used_step < $4
      returning uuid, username, session_version, totp_enabled_at, recovery_code_hashes`,
      [...identity, step],
    )
    return rows[0]
  }
  const hash = await hashRecoveryCode(code, env)
  if (!hash) return null
  const { rows } = await pool.query(
    `update public.users set recovery_code_hashes=recovery_code_hashes - $4::text
    where uuid=$1 and session_version=$2 and totp_secret_enc=$3 and recovery_code_hashes ? $4::text
    returning uuid, username, session_version, totp_enabled_at, recovery_code_hashes`,
    [...identity, hash],
  )
  return rows[0]
}

export function authentication(s, devices, attempt, { confirmed, rotate }) {
  const env = { JWT_SECRET: s.jwt }
  const pending = new Map()
  const lifetime = 5 * 60_000

  async function finish(ctx, user) {
    await s.audit({ user }, 'login')
    return devices.issue(ctx, user)
  }
  async function login(ctx) {
    const { username, password } = ctx.body
    if (
      typeof username !== 'string' ||
      !username.trim() ||
      /[\x00-\x1f\x7f]/.test(username) ||
      Buffer.byteLength(username) > 512 ||
      typeof password !== 'string' ||
      !password ||
      password.length > 4096
    )
      throw problem(400, 'invalid_input', '请输入账号与密码')
    const user = await attempt(ctx, 'login', username.trim().toLowerCase(), async () => {
      const {
        rows: [row],
      } = await s.pool.query(
        `select uuid,username,session_version,passwd,
        totp_enabled_at,recovery_code_hashes from public.users where username=$1`,
        [username.trim()],
      )
      if (!(await verifyPassword(password, row?.passwd)) || !row) return null
      // Recheck the version after the expensive password verification. A concurrent
      // credential change may have revoked the account while PBKDF2 was running.
      const fresh = await s.pool.query(
        `select 1 from public.users where uuid=$1 and session_version=$2 and passwd=$3`,
        [row.uuid, row.session_version, row.passwd],
      )
      return fresh.rowCount ? row : null
    })
    if (!user.totp_enabled_at) return finish(ctx, user)
    const challenge = token()
    const now = Date.now()
    for (const [id, item] of pending) if (item.expires <= now) pending.delete(id)
    if (pending.size >= 256) pending.delete(pending.keys().next().value)
    pending.set(challenge, {
      uuid: user.uuid,
      version: user.session_version,
      ip: ctx.ip,
      expires: now + lifetime,
    })
    return { mfa_required: true, challenge }
  }

  async function complete(ctx) {
    const { challenge, code } = ctx.body
    const saved = pending.get(challenge)
    if (!saved || saved.ip !== ctx.ip || saved.expires <= Date.now()) throw staleChallenge()
    const user = await attempt(ctx, 'mfa', saved.uuid, async () => {
      if (pending.get(challenge) !== saved || saved.expires <= Date.now()) throw staleChallenge()
      const {
        rows: [row],
      } = await s.pool.query(
        `select uuid, session_version, totp_secret_enc, totp_last_used_step
        from public.users where uuid=$1 and session_version=$2 and totp_enabled_at is not null`,
        [saved.uuid, saved.version],
      )
      if (!row) throw staleChallenge()
      const accepted = await consume(s.pool, env, row, code)
      if (accepted) pending.delete(challenge)
      return accepted
    })
    return finish(ctx, user)
  }

  async function verify(ctx) {
    await confirmed(ctx, (row) => (row.totp_enabled_at ? consume(s.pool, env, row, ctx.body.code) : true))
    return devices.refresh(ctx.user)
  }

  async function setup(ctx) {
    await confirmed(ctx, (row) => {
      if (row.totp_enabled_at) throw problem(409, 'mfa_active', '双重验证已开启')
      return true
    })
    const { secret, uri } = newAuthenticator(ctx.user.username),
      setup_token = token()
    const encrypted = await encryptTotpSecret(secret, ctx.user.uuid, env)
    devices.get(ctx.user).setup = { encrypted, setup_token, expires: Date.now() + lifetime }
    return { secret, uri, setup_token }
  }

  async function enable(ctx) {
    const session = devices.get(ctx.user),
      draft = session.setup
    if (!draft || draft.setup_token !== ctx.body.setup_token || draft.expires <= Date.now())
      throw staleSetup()
    const step = await attempt(ctx, 'mfa', ctx.user.uuid, async () => {
      if (devices.get(ctx.user).setup !== draft || draft.expires <= Date.now()) throw staleSetup()
      const secret = await decryptTotpSecret(draft.encrypted, ctx.user.uuid, env)
      return validStep(secret, checkCode(ctx.body.code), -1)
    })
    const { codes, hashes } = await generateRecoveryCodes(env)
    const state = await rotate(
      ctx,
      'mfa_enabled',
      `totp_enabled_at=now(), totp_secret_enc=$3,
      totp_last_used_step=$4,recovery_code_hashes=$5::jsonb,`,
      [draft.encrypted, step, JSON.stringify(hashes)],
    )
    return { ...state, recoveryCodes: codes }
  }

  async function reset(ctx, disable) {
    if (!(await devices.status(ctx)).mfa) throw required()
    if (disable)
      return rotate(
        ctx,
        'mfa_disabled',
        `totp_enabled_at=null,totp_secret_enc=null,
      totp_last_used_step=-1,recovery_code_hashes='[]'::jsonb,`,
      )
    const { codes, hashes } = await generateRecoveryCodes(env)
    const state = await rotate(ctx, 'recovery_renewed', 'recovery_code_hashes=$3::jsonb,', [
      JSON.stringify(hashes),
    ])
    return { ...state, recoveryCodes: codes }
  }

  s.api.route('POST', '/api/login', 'auth', login)
  s.api.route('POST', '/api/login/mfa', 'auth', complete)
  s.api.route('POST', '/api/admin/account/verify', 'session', verify)
  s.api.route('POST', '/api/admin/account/mfa/setup', 'sensitive', setup)
  s.api.route('POST', '/api/admin/account/mfa/enable', 'sensitive', enable)
  s.api.route('POST', '/api/admin/account/mfa/recovery-codes', 'sensitive', (ctx) => reset(ctx, false))
  s.api.route('POST', '/api/admin/account/mfa/disable', 'sensitive', (ctx) => reset(ctx, true))
  return () => pending.clear()
}
