import { problem } from '../http.mjs'

// Historic audit records can contain complete probe URLs or provider diagnostics.
// Leave the immutable record intact; never serve those details to a browser.
function safeDetail(detail) {
  if (typeof detail !== 'string') return ''
  detail = detail.slice(0, 400)
  if (
    /\b(?:https?|tcp|otpauth):\/\/|(?:bearer|password|passwd|secret|token|smtp|webhook|authorization|cookie|api.key|密码|密钥|验证码|恢复码)[\s=:：]|[\w-]{40,}|\S+@\S+\.\S+/i.test(
      detail,
    )
  )
    return '已隐藏敏感详情'
  return detail.slice(0, 320).replace(/[\x00-\x1f\x7f]/g, ' ')
}
const actionPattern = /^[a-zA-Z0-9_.:-]{1,80}$/
export async function record(db, ctx, action, detail = '') {
  if (!actionPattern.test(action)) throw Error('Invalid audit action')
  const level = action.endsWith('_failed') ? 'warning' : 'info'
  await db.query('insert into public.audit_logs ("user", action, detail, level) values ($1,$2,$3,$4)', [
    ctx?.user?.username ?? 'system',
    action,
    safeDetail(detail),
    level,
  ])
}

export async function auditPage(pool, { url }) {
  const before = url.searchParams.get('before'),
    action = url.searchParams.get('action') || null
  const limit = Number(url.searchParams.get('limit') ?? 40)
  if (
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 100 ||
    (before !== null && (!/^[1-9]\d{0,18}$/.test(before) || BigInt(before) > 9223372036854775807n)) ||
    (action && !actionPattern.test(action))
  )
    throw problem(400, 'invalid_filter', '日志筛选条件有误')
  const { rows } = await pool.query(
    `select id::text as id, time, "user", action, detail, level
    from public.audit_logs a where ($1::bigint is null or a.id < $1)
      and ($2::text is null or action=$2) order by a.id desc limit $3`,
    [before, action, limit + 1],
  )
  const entries = rows.slice(0, limit).map((r) => ({ ...r, detail: safeDetail(r.detail) }))
  return { entries, next: rows.length > limit ? entries.at(-1).id : null }
}
