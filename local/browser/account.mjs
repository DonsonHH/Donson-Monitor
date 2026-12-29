import { context, origin, login, finish, state } from './fixture.mjs'
import { totpCode } from '../native/identity/mfa.mjs'
import { strict as assert } from 'node:assert'
const ctx = await context(1240, 820, 'dark', 'reduce')
const p = await ctx.newPage()
p.setDefaultTimeout(6500)
const nav = async (page, part) => page.goto(origin + part, { waitUntil: 'domcontentloaded', timeout: 20000 })
const heading = (name) => p.getByRole('heading', { name, exact: true }).waitFor(),
  btn = (page, name) => page.getByRole('button', { name, exact: true }),
  radio = (page, name) => page.getByRole('radio', { name, exact: true }).click(),
  input = (page, name, text) => page.getByLabel(name, { exact: true }).fill(text)
const act = async (name, path, page = p) => {
  const [res] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith(path) && r.request().method() !== 'GET'),
    btn(page, name).click(),
  ])
  assert.equal(res.status(), 200, 'status ' + res.status())
  return res.json()
}
const slide = async (name, path) => {
  await btn(p, name).click()
  const control = p.getByRole('alertdialog').getByRole('slider')
  await control.waitFor()
  const wait = p.waitForResponse((r) => r.url().endsWith(path) && r.request().method() !== 'GET')
  await control.focus()
  await p.keyboard.down('Space')
  await p.waitForTimeout(1250)
  await p.keyboard.up('Space')
  const r = await wait
  assert.equal(r.status(), 200, 'slide ' + r.status())
  return r.json()
}
const mark = (s) => console.log('OK', s)
try {
  await login(p)
  await p.locator('.machine-row').first().waitFor()
  const other = await ctx.newPage()
  await nav(other, '/admin/nodes')
  await other.locator('.machine-row').first().waitFor()
  await p.bringToFront()
  await btn(p, '账号菜单').click()
  await p.getByRole('menuitem', { name: /退出/ }).click()
  await other.getByRole('heading', { name: '管理员登录' }).waitFor()
  assert.equal(await other.locator('.machine-row').count(), 0)
  await p.bringToFront()
  mark('cross-tab logout clears admin view')
  await login(p)
  await other.locator('.machine-row').first().waitFor()
  await radio(p, '设置')
  // This tab leaves the settings editor while a write is still in flight.
  // Its session will be replaced by the MFA change before the denial arrives.
  await input(p, '副标题', 'Pending synthetic edit')
  await p.evaluate(() => {
    const send = window.fetch
    const gate = Promise.withResolvers()
    window.fetch = async (path, init) => {
      if (path === '/api/admin/settings' && init?.method === 'PATCH') {
        window.fetch = send
        window.releaseSave = gate.resolve
        await gate.promise
      }
      return send(path, init)
    }
  })
  await btn(p, '保存设置').click()
  await p.waitForFunction(() => !!window.releaseSave)
  await radio(p, '安全')
  await heading('登录与密码')
  await radio(p, '双重验证')
  await input(p, '当前密码', state.password)
  const draft = await act('绑定验证器', '/mfa/setup')
  await p.getByAltText('验证器绑定二维码').waitFor()
  const step = Math.floor(Date.now() / 30000)
  await input(p, '六位动态验证码', totpCode(draft.secret, step))
  // The server closes the previous private socket before the response with
  // new cookies and single-use codes can arrive. Exercise that ordering.
  await p.route(
    '**/api/admin/account/mfa/enable',
    async (route) => {
      const response = await route.fetch()
      await new Promise((done) => setTimeout(done, 350))
      await route.fulfill({ response })
    },
    { times: 1 },
  )
  const on = await act('启用验证', '/mfa/enable')
  await heading('保存一次性恢复码')
  assert.equal(on.recoveryCodes.length, 8)
  await p.getByText(on.recoveryCodes[0], { exact: false }).first().waitFor()
  const denial = p.waitForResponse('**/api/admin/settings')
  await p.evaluate(() => window.releaseSave())
  assert.equal((await (await denial).json()).error, 'csrf_invalid')
  await p.waitForTimeout(350)
  assert(await p.getByText(on.recoveryCodes[0], { exact: false }).first().isVisible())
  mark('a late settings denial cannot discard new recovery codes')
  await btn(p, '已妥善保存').click()
  await heading('双重验证')
  mark('enrolled, QR, recovery list shown only once')
  await btn(p, '账号菜单').click()
  await p.getByRole('menuitem', { name: /退出/ }).click()
  await heading('网络速率')
  await p.getByRole('link', { name: '管理', exact: true }).click()
  await input(p, '账号', state.username)
  await input(p, '密码', state.password)
  await act('登录', '/api/login')
  await heading('双重验证')
  await input(p, '验证码或恢复码', on.recoveryCodes[0])
  await act('验证', '/api/login/mfa')
  await p.locator('.machine-row').first().waitFor()
  mark('MFA login with one recovery code')
  await radio(p, '设置')
  await radio(p, '安全')
  await radio(p, '双重验证')
  await p.getByText('7', { exact: true }).first().waitFor()
  // Hold the old session's fallback poll until the server has rotated it.
  // Its 401 must not discard the replacement codes in the pending HTTP reply.
  let holdLive = true
  await p.routeWebSocket('**/api/admin/live', (socket) => {
    if (!holdLive) socket.connectToServer()
  })
  const fallback = async () => {
    const poll = Promise.withResolvers()
    await p.route(
      '**/api/admin/overview',
      async (route) => {
        await route.fulfill({ status: await poll.promise, json: { error: 'unauthorized' } })
      },
      { times: 1 },
    )
    const sent = p.waitForRequest('**/api/admin/overview')
    await p.evaluate(() => window.dispatchEvent(new Event('online')))
    await sent
    return async (status) => {
      const ended = p.waitForResponse('**/api/admin/overview')
      poll.resolve(status)
      assert.equal((await ended).status(), status)
    }
  }
  const holdReply = async (path) =>
    p.evaluate((suffix) => {
      const fetchOriginal = window.fetch
      const gate = Promise.withResolvers()
      window.releaseReply = gate.resolve
      window.fetch = async (...args) => {
        const response = await fetchOriginal(...args)
        if (response.url.endsWith(suffix)) {
          window.fetch = fetchOriginal
          await response.clone().arrayBuffer()
          await gate.promise
        }
        return response
      }
    }, path)
  await holdReply('/mfa/recovery-codes')
  const oldPoll = await fallback()
  const issued = p.waitForResponse('**/api/admin/account/mfa/recovery-codes')
  const submitted = slide('更新恢复码', '/mfa/recovery-codes')
  await issued
  holdLive = false
  await oldPoll(401)
  await p.waitForTimeout(350)
  await p.evaluate(() => window.releaseReply())
  const fresh = await submitted
  assert.equal(fresh.recoveryCodes.length, 8)
  await heading('保存一次性恢复码')
  assert(await p.getByText(fresh.recoveryCodes[0], { exact: false }).first().isVisible())
  mark('an old fallback 401 cannot hide newly issued recovery codes')
  await btn(p, '已妥善保存').click()

  // Deliver a close in the other order, after the new session is committed
  // but before React has run the old stream's layout-effect cleanup.
  holdLive = true
  const checked = p.waitForResponse('**/api/session')
  await p.evaluate(() => {
    const WebSocketOriginal = window.WebSocket
    let old
    window.WebSocket = class extends WebSocketOriginal {
      constructor(...args) {
        super(...args)
        old = this
      }
    }
    window.dispatchEvent(new Event('online'))
    window.WebSocket = WebSocketOriginal
    const closed = old.onclose
    const post = BroadcastChannel.prototype.postMessage
    BroadcastChannel.prototype.postMessage = function (value) {
      if (this.name === 'monitor-session' && value === 'change') {
        BroadcastChannel.prototype.postMessage = post
        closed.call(old, new CloseEvent('close', { code: 4401 }))
        window.deliveredClose = true
      }
      return post.call(this, value)
    }
  })
  await checked
  holdLive = false
  const late = await slide('更新恢复码', '/mfa/recovery-codes')
  await heading('保存一次性恢复码')
  assert.equal(await p.evaluate(() => window.deliveredClose), true)
  assert(await p.getByText(late.recoveryCodes[0], { exact: false }).first().isVisible())
  await btn(p, '已妥善保存').click()
  mark('a late close from the previous stream cannot reset a committed session')
  await slide('关闭双重验证', '/mfa/disable')
  await btn(p, '绑定验证器').waitFor()
  mark('reissue and disable MFA')
  await radio(p, '账号')
  await input(p, '当前密码', state.password)
  await input(p, '账号', 'qa-admin')
  await input(p, '新密码', state.password + 'next')
  await input(p, '再次输入新密码', state.password + 'next')
  await act('更新账号', '/api/admin/account')
  assert((await p.getByLabel('账号', { exact: true }).inputValue()) === 'qa-admin')
  await p.waitForTimeout(300)
  await input(p, '当前密码', state.password + 'next')
  await input(p, '账号', state.username)
  await input(p, '新密码', state.password)
  await input(p, '再次输入新密码', state.password)
  await act('更新账号', '/api/admin/account')
  mark('renamed user and changed password twice')
  await radio(p, '设备')
  await slide('退出其他设备', '/account/revoke')
  await p.waitForTimeout(200)
  assert((await (await ctx.request.get(origin + '/api/session')).json()).authenticated)
  mark('device revocation keeps current browser')
  await radio(p, '站点')
  const secondary = await ctx.newPage()
  await nav(secondary, '/admin/settings/site')
  await input(secondary, '副标题', 'Another edit')
  await p.bringToFront()
  await input(p, '副标题', 'Primary edit')
  await act('保存设置', '/api/admin/settings')
  await secondary.bringToFront()
  const race = secondary.waitForResponse(
    (r) => r.url().endsWith('/admin/settings') && r.request().method() === 'PATCH',
  )
  await btn(secondary, '保存设置').click()
  assert.equal((await race).status(), 409)
  await btn(secondary, '重新载入').click()
  await secondary.getByRole('alert').filter({ hasText: /草稿/ }).waitFor({ state: 'detached' })
  assert.equal(await secondary.getByLabel('副标题', { exact: true }).inputValue(), 'Primary edit')
  await p.bringToFront()
  await input(p, '副标题', '')
  await act('保存设置', '/admin/settings')
  const saved = await ctx.request.get(origin + '/api/admin/settings')
  assert.equal((await saved.json()).values.site_subtitle, '')
  await secondary.bringToFront()
  await input(secondary, '副标题', 'Another pending change')
  const stale = secondary.waitForResponse(
    (r) => r.url().endsWith('/admin/settings') && r.request().method() === 'PATCH',
  )
  await btn(secondary, '保存设置').click()
  assert.equal((await stale).status(), 409)
  assert.equal(await secondary.getByLabel('副标题', { exact: true }).inputValue(), 'Another pending change')
  await p.bringToFront()
  mark('stale settings handled 409 + reload')
  await radio(p, '告警')
  await heading('通知渠道')
  await p.getByRole('combobox', { name: '发送方式' }).click()
  await p.getByRole('option', { name: 'Webhook', exact: true }).click()
  await input(p, '接收地址', 'https://alerts.example.org/only-synthetic')
  const settings = await act('保存设置', '/admin/settings')
  assert(!JSON.stringify(settings).includes('only-synthetic'))
  await p.waitForTimeout(400)
  assert.equal(await p.getByLabel('接收地址', { exact: true }).inputValue(), '')
  await p.getByText('清除接收地址', { exact: true }).click()
  await act('保存设置', '/admin/settings')
  await p.getByRole('combobox', { name: '发送方式' }).click()
  await p.getByRole('option', { name: '关闭', exact: true }).click()
  await act('保存设置', '/admin/settings')
  mark('credentials hidden on save, explicit clear, channel off')
  holdLive = true
  const revoked = await fallback()
  const denySession = () =>
    p.route('**/api/session', (route) => route.fulfill({ json: { authenticated: false } }), { times: 1 })
  await denySession()
  await revoked(403)
  await heading('管理员登录')
  assert.equal(await p.getByRole('heading', { name: '通知渠道' }).count(), 0)
  mark('fallback revocation outside rotation unmounts private content')
  holdLive = false
  // The denial was scoped to one read. Revalidate the real preview session
  // as the browser would when another tab completes a login.
  await other.evaluate(() => {
    const channel = new BroadcastChannel('monitor-session')
    channel.postMessage('change')
    channel.close()
  })
  await radio(p, '设置')
  await radio(p, '安全')
  await heading('登录与密码')
  await input(p, '当前密码', 'not-the-preview-password')
  await input(p, '账号', 'ignored-edit')
  await holdReply('/api/admin/account')
  holdLive = true
  const invalid = await fallback()
  await denySession()
  const failed = p.waitForResponse('**/api/admin/account')
  await btn(p, '更新账号').click()
  assert([400, 401, 403, 422].includes((await failed).status()))
  await invalid(401)
  await p.waitForTimeout(350)
  await p.evaluate(() => window.releaseReply())
  await heading('管理员登录')
  assert.equal(await p.getByRole('heading', { name: '登录与密码' }).count(), 0)
  mark('a failed account change honors revocation received during rotation')
} finally {
  await finish()
}
