import { problem } from '../http.mjs'

// Preserve the existing 15-minute window, five failures, and 30s .. 15m lockout.
const recordFailure = `with attempts as (
  insert into public.login_rate_limits as old (bucket, failures, first_failed_at, last_failed_at)
  select b, 1, now(), now() from unnest($1::text[]) as b order by b
  on conflict (bucket) do update set
    failures = case when old.first_failed_at < now() - interval '15 minutes' then 1 else least(100,old.failures+1) end,
    first_failed_at = case when old.first_failed_at < now() - interval '15 minutes' then now() else old.first_failed_at end,
    last_failed_at = now(), failure_revision = gen_random_uuid(),
    locked_until = case when old.first_failed_at >= now() - interval '15 minutes' and old.failures >= 4
      then greatest(old.locked_until, now() + interval '1 second' * least(900,30 * power(2, least(5,old.failures-4))))
      else null end
  returning failures
) select max(failures) as count from attempts`

function limited(ctx, seconds) {
  ctx.res.setHeader('Retry-After', String(seconds))
  return problem(429, 'rate_limited', `验证次数过多，请在 ${seconds} 秒后重试`)
}

// Restrict CPU-bound work up front and serialize checks from one address. The
// database can then be returned to the pool while PBKDF2 runs on a worker.
export function attempts(s) {
  const pending = new Map()
  let running = 0
  async function run(ctx, kind, subject, verify) {
    const buckets = [`${kind}:ip:${ctx.ip}`, `${kind}:ip-user:${ctx.ip}:${subject}`]
    const observed = await s.pool.query(
      `select bucket, failure_revision,
      ceil(extract(epoch from locked_until - now())) as retry from public.login_rate_limits
      where bucket=any($1::text[])`,
      [buckets],
    )
    const retry = Math.max(0, ...observed.rows.map((r) => Number(r.retry)))
    if (retry) throw limited(ctx, retry)
    if (running >= 8) throw limited(ctx, 2)
    running++
    let result
    try {
      result = await verify()
    } finally {
      running--
    }
    if (!result) {
      const {
        rows: [failure],
      } = await s.pool.query(recordFailure, [buckets])
      if (failure.count === 1 || failure.count === 5)
        await s.audit(
          ctx,
          kind === 'login' ? 'login_failed' : 'verification_failed',
          failure.count === 5 ? '验证已暂时锁定' : '身份验证失败',
        )
      throw kind === 'login'
        ? problem(401, 'invalid_credentials', '账号或密码不正确')
        : problem(400, 'verification_failed', '验证未通过，请检查密码或使用新的验证码')
    }
    if (observed.rowCount)
      await s.pool.query(
        `delete from public.login_rate_limits l using
        jsonb_to_recordset($1::jsonb) as known(bucket text, failure_revision uuid)
        where l.bucket=known.bucket and l.failure_revision=known.failure_revision`,
        [JSON.stringify(observed.rows)],
      )
    return result
  }
  return async function attempt(ctx, kind, subject, verify) {
    if (!s.limit(`verify:${ctx.ip}`, 30, 60_000)) throw limited(ctx, 60)
    const previous = pending.get(ctx.ip)
    if ((previous?.depth ?? 0) >= 10) throw limited(ctx, 3)
    const task = (previous?.done ?? Promise.resolve()).then(() => run(ctx, kind, subject, verify))
    const entry = { depth: (previous?.depth ?? 0) + 1, done: task.catch(() => {}) }
    pending.set(ctx.ip, entry)
    try {
      return await task
    } finally {
      if (pending.get(ctx.ip) === entry) pending.delete(ctx.ip)
    }
  }
}
