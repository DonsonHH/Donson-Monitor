// The preview intentionally combines both UIs. Test the two deployed builds
// through different listeners as well, with disposable accounts and no jobs.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { get } from 'node:http'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { freePort, scratch } from '../scratch.mjs'
import { initialize } from '../db.mjs'
import { connect } from '../config.mjs'
import { seed, report } from '../fixtures.mjs'
import { serve } from '../native/serve.mjs'

const cluster = await scratch()
let app, browser, pool
try {
  const db = await cluster.create('monitor_channels')
  const rolePassword = randomBytes(32).toString('hex')
  await initialize(db, rolePassword)
  const { password, nodes } = await seed(db)
  pool = connect({ ...db.options, user: 'cf_monitor_worker', password: rolePassword })
  const port = await freePort(),
    adminPort = await freePort()
  const origin = `http://127.0.0.1:${port}`,
    desk = `http://monitor.localhost:${adminPort}`
  const runtime = {
    port,
    adminPort,
    pool,
    dir: join(cluster.dir, 'runtime'),
    jwt: randomBytes(32).toString('hex'),
  }
  app = await serve({ ...runtime, origin })
  await report(origin, nodes[0])
  browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--disable-webgl', '--disable-gpu'],
  })
  const context = await browser.newContext({ reducedMotion: 'reduce', serviceWorkers: 'block' })
  context.setDefaultTimeout(12000)
  const errors = []
  await context.route('**/*', (r) => {
    const u = new URL(r.request().url())
    if ([origin, desk].includes(u.origin) || ['data:', 'blob:'].includes(u.protocol)) return r.continue()
    errors.push('external')
    return r.abort()
  })
  const page = await context.newPage()
  page.on('pageerror', () => errors.push('page'))
  const socket = (url) => page.waitForEvent('websocket', (ws) => ws.url() === url.replace('http:', 'ws:'))
  const connected = socket(origin + '/api/public/live')
  await page.goto(origin)
  await connected
  await page.locator('.connection[data-link=live]').first().waitFor()
  const visitorCount = async () => {
    await page.getByRole('radio', { name: '节点', exact: true }).click()
    await page.locator('.machine-row').nth(8).waitFor()
    assert.equal(await page.locator('.machine-row').count(), 9)
    assert.equal(await page.getByText('Console enrollment', { exact: true }).count(), 0)
  }
  await visitorCount()
  for (const width of [2278, 390]) {
    await page.setViewportSize({ width, height: 900 })
    assert.equal(await page.getByRole('link', { name: '管理', exact: true }).count(), 0)
  }
  assert.equal((await page.goto(origin + '/admin/login')).status(), 404)
  console.log('OK public build shows live visitors without an admin link or login document')
  // Production sets Secure cookies for an HTTPS site, while SSH ends on a local HTTP origin.
  await app.close()
  const site = 'https://monitor.example.org'
  app = await serve({ ...runtime, origin: site })
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto(desk + '/admin')
  await page.getByLabel('账号', { exact: true }).fill('preview')
  const secret = page.getByLabel('密码', { exact: true })
  await secret.fill(password)
  const privateSocket = socket(desk + '/api/admin/live')
  await secret.press('Enter')
  await privateSocket
  await page.locator('.machine-row').nth(9).waitFor()
  assert.equal((await context.cookies(origin)).length, 0)
  const cookies = await context.cookies(desk)
  assert(
    cookies.some(
      (c) =>
        c.name === 'dm_session' &&
        c.httpOnly &&
        c.secure &&
        c.sameSite === 'Strict' &&
        c.domain === 'monitor.localhost',
    ),
  )
  const reconnected = socket(desk + '/api/admin/live')
  await page.reload()
  await reconnected
  await page.locator('.machine-row').nth(9).waitFor()
  const cookie = cookies.map((c) => c.name + '=' + c.value).join('; ')
  const blocked = await new Promise((resolve, reject) => {
    get(
      origin + '/api/admin/overview',
      { headers: { Host: new URL(site).host, Cookie: cookie } },
      resolve,
    ).on('error', reject)
  })
  assert.equal(blocked.statusCode, 404)
  let body = ''
  for await (const part of blocked) body += part
  assert(!body.includes(nodes[9].uuid))
  console.log('OK private session and admin WebSocket work only on the console listener')
  await page.getByRole('link', { name: '添加', exact: true }).click()
  await page.getByLabel('节点名称', { exact: true }).fill('Console enrollment')
  await page.getByRole('button', { name: '创建节点', exact: true }).click()
  for (const name of ['Bash', 'PowerShell 7']) {
    await page.getByRole('radio', { name, exact: true }).click()
    const script = await page.locator('.enrollment').innerText()
    assert(script.includes(`'${site}'`) && !script.includes(desk))
  }
  await page.getByRole('link', { name: '公开页', exact: true }).click()
  await page.locator('.connection[data-link=live]').first().waitFor()
  await visitorCount()
  assert.deepEqual(errors, [])
  console.log(
    'OK both enrollment commands use the visitor-facing origin and returning to overview hides private nodes',
  )
} finally {
  await browser?.close()
  await app?.close()
  await pool?.end()
  await cluster.close()
}
