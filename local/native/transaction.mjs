import { problem } from './http.mjs'
// Restrict lock waits without leaving timeouts or failed transactions on a pooled connection.
export async function transaction(pool, work) {
  const db = await pool.connect()
  let broken = false
  try {
    await db.query("begin; set local lock_timeout='3s'")
    const result = await work(db)
    await db.query('commit')
    return result
  } catch (error) {
    try {
      await db.query('rollback')
    } catch {
      broken = true
    }
    if (['55P03', '40001', '40P01', '23503'].includes(error.code))
      throw problem(409, 'conflict', '数据已变更，请刷新后重试')
    throw error
  } finally {
    db.release(broken)
  }
}
