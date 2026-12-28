import { problem } from '../http.mjs'

export function requireValue(condition, message = '请检查所填内容') {
  if (!condition) throw problem(400, 'invalid_input', message)
}
export function numberIn(value, min, max) {
  return Number.isSafeInteger(value) && min <= value && value <= max
}
export function validName(value) {
  requireValue(
    typeof value === 'string' && value.trim().length && value.length <= 120 && !/[\x00-\x1f\x7f]/.test(value),
    '名称应为 1 至 120 个字符',
  )
  return value.trim()
}
export function parseId(value) {
  requireValue(
    typeof value === 'string' && /^[1-9]\d{0,15}$/.test(value) && Number.isSafeInteger(Number(value)),
    '编号无效',
  )
  return Number(value)
}
export function allowed(body, fields) {
  requireValue(
    body &&
      typeof body === 'object' &&
      !Array.isArray(body) &&
      Object.keys(body).every((key) => fields.includes(key)),
    '包含无法保存的字段',
  )
}
export async function confirmedClients(db, ids, maximum = 100) {
  requireValue(
    Array.isArray(ids) &&
      ids.length <= maximum &&
      ids.every((id) => typeof id === 'string' && id.length > 0 && id.length <= 128 && !id.includes('\0')) &&
      new Set(ids).size === ids.length,
    '请选择有效的节点',
  )
  if (!ids.length) return
  const { rowCount } = await db.query(
    'select uuid from clients where uuid=any($1::text[]) order by uuid for key share',
    [ids],
  )
  if (rowCount !== ids.length) throw problem(409, 'clients_changed', '节点已变更，请刷新后重试')
}
