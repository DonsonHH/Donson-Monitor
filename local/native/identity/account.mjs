import { transaction } from '../transaction.mjs'
import { problem } from '../http.mjs'
import { hashPassword, verifyPassword } from './password.mjs'
import { expired } from './sessions.mjs'
import { record } from './audit.mjs'

function validateChange({ username, newPassword }) {
  if (username === undefined && newPassword === undefined)
    throw problem(400, 'invalid_input', '请选择要修改的账号或密码')
  if (
    username !== undefined &&
    (typeof username !== 'string' ||
      !username.trim() ||
      Buffer.byteLength(username.trim()) > 64 ||
      /[\x00-\x1f\x7f]/.test(username))
  )
    throw problem(400, 'invalid_username', '账号不能为空，最多 64 个字节')
  if (
    newPassword !== undefined &&
    (typeof newPassword !== 'string' ||
      !newPassword.trim() ||
      [...newPassword].length < 12 ||
      [...newPassword].length > 512)
  )
    throw problem(400, 'invalid_password', '新密码长度应为 12 至 512 个字符')
}

export function accounts(s, devices, attempt) {
  async function confirmed(ctx, afterPassword = () => true) {
    const { password } = ctx.body
    if (typeof password !== 'string' || !password || password.length > 4096)
      throw problem(400, 'invalid_password', '请输入当前密码')
    const { uuid, session_version } = ctx.user
    return attempt(ctx, 'mfa', uuid, async () => {
      const {
        rows: [row],
      } = await s.pool.query(
        `select passwd,uuid,session_version,totp_enabled_at,totp_secret_enc,totp_last_used_step from public.users
        where uuid=$1 and session_version=$2`,
        [uuid, session_version],
      )
      if (!row) throw expired()
      if (!(await verifyPassword(password, row.passwd))) return null
      devices.get(ctx.user)
      return afterPassword(row)
    })
  }

  async function rotate(ctx, action, assignments = '', values = []) {
    const { uuid, session_version } = ctx.user
    const user = await transaction(s.pool, async (client) => {
      devices.get(ctx.user)
      // assignments is a fixed fragment supplied only by the handlers below. All data is bound.
      const {
        rows: [updated],
      } = await client.query(
        `update public.users set ${assignments}
        session_version=session_version+1,updated_at=now() where uuid=$1 and session_version=$2
        returning uuid,username,session_version,totp_enabled_at,recovery_code_hashes`,
        [uuid, session_version, ...values],
      )
      if (!updated) throw expired()
      await record(client, ctx, action)
      return updated
    })
    return devices.replace(ctx, user)
  }

  async function change(ctx) {
    validateChange(ctx.body)
    const { username, newPassword } = ctx.body
    await confirmed(ctx)
    const hash = newPassword === undefined ? null : await hashPassword(newPassword)
    try {
      return await rotate(
        ctx,
        'account_changed',
        `username=coalesce($3,username),passwd=coalesce($4,passwd),
        password_changed_at=case when $4::text is null then password_changed_at else now() end,`,
        [username?.trim(), hash],
      )
    } catch (error) {
      if (error.code === '23505') throw problem(409, 'name_in_use', '账号名已被占用')
      throw error
    }
  }
  s.api.route('POST', '/api/admin/account', 'sensitive', change)
  s.api.route('POST', '/api/admin/account/revoke', 'sensitive', (ctx) => rotate(ctx, 'sessions_revoked'))
  return { confirmed, rotate }
}
