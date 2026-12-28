import { context, origin, state, finish } from './fixture.mjs'
import assert from 'node:assert/strict'
const ctx = await context(1340, 850, 'light', 'reduce'),
  p = await ctx.newPage()
p.setDefaultTimeout(8500)
const btn = (name, root = p) => root.getByRole('button', { name, exact: true })
const replies = []
p.on('response', (r) => {
  if (r.url().endsWith('/account/revoke')) replies.push(r.status())
})
async function trigger() {
  const box = p.getByRole('alertdialog')
  if (!(await box.isVisible())) await btn('退出其他设备').click()
  const slider = box.getByRole('slider')
  await slider.focus()
  await p.keyboard.down('Space')
  await p.waitForTimeout(1300)
  await p.keyboard.up('Space')
  await p.getByRole('heading', { name: '确认身份' }).waitFor()
}
try {
  await p.goto(origin + '/admin/settings/account')
  await p.getByLabel('账号', { exact: true }).fill(state.username)
  await p.getByLabel('密码', { exact: true }).fill(state.password)
  await p.getByLabel('密码', { exact: true }).press('Enter')
  await p.getByRole('heading', { name: '登录与密码' }).waitFor()
  console.log('OK enter to sign in')
  const session = async () => await (await ctx.request.get(origin + '/api/session')).json()
  const before = await session()
  assert(before.authenticated)
  const wait = Date.parse(before.verifiedUntil) - Date.now() + 1700
  assert(wait > 0 && wait < 303000)
  console.log('Waiting for server verification expiry', Math.round(wait / 1000))
  await p.getByRole('radio', { name: '设备', exact: true }).click()
  await p.waitForTimeout(wait)
  await trigger()
  const verify = p.getByRole('dialog', { name: '确认身份' })
  await btn('取消', verify).click()
  await p.waitForTimeout(2100)
  assert.deepEqual(replies, [403])
  assert((await session()).csrf === before.csrf)
  console.log('OK cancel, zero side effects')
  await trigger()
  await verify.getByLabel('当前密码', { exact: true }).fill(state.password)
  await btn('验证', verify).click()
  await p.getByRole('alertdialog').waitFor({ state: 'hidden' })
  await p.waitForTimeout(500)
  const after = await session()
  assert(after.authenticated && after.csrf !== before.csrf)
  assert.deepEqual(replies, [403, 403, 200])
  console.log('OK exactly one commit after step-up, session renewed')
} finally {
  await finish()
}
