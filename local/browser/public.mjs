import { origin, context, finish } from './fixture.mjs'
import assert from 'node:assert/strict'
const ctx = await context(1440, 900),
  p = await ctx.newPage()
try {
  const background = await ctx.newPage()
  const reads = []
  background.on('request', (r) => {
    const path = new URL(r.url()).pathname
    if (path.startsWith('/api/')) reads.push(path)
  })
  background.on('websocket', () => reads.push('socket'))
  await background.addInitScript(() => {
    Object.defineProperty(document, 'hidden', { value: true, configurable: true })
  })
  for (const [path, endpoint] of [
    ['/', '/api/public/websites'],
    ['/admin', '/api/session'],
  ]) {
    reads.length = 0
    await background.goto(origin + path, { waitUntil: 'networkidle' })
    assert.deepEqual(reads, [])
    const reloaded = background.waitForResponse((r) => new URL(r.url()).pathname === endpoint)
    await background.evaluate(() => {
      delete document.hidden
      document.dispatchEvent(new Event('visibilitychange'))
    })
    assert.equal((await reloaded).status(), 200)
    assert.equal(reads.filter((item) => item === endpoint).length, 1)
  }
  await background.close()
  console.log('OK hidden public and admin tabs defer network until visible')
  await p.goto(origin)
  const visible = (t) => p.getByText(t, { exact: true }).first().waitFor()
  await visible('网络速率')
  await visible('需要关注')
  await visible('模拟数据')
  await p.locator('.connection[data-link=live]').first().waitFor()
  assert.equal(await p.getByText('内部测试', { exact: false }).count(), 0)
  const chart = p.locator('.plot-frame').first()
  await chart.focus()
  await chart.press('Home')
  const early = await p.locator('.plot-tip time').innerText()
  await chart.press('End')
  assert.notEqual(early, await p.locator('.plot-tip time').innerText())
  await chart.press('Escape')
  await p
    .getByRole('link', { name: /SGP-01/ })
    .first()
    .click()
  await visible('SGP-01')
  await visible('本期流量')
  await p.getByRole('radio', { name: '1 小时', exact: true }).first().click()
  await p.locator('.plot').first().waitFor()
  await p.setViewportSize({ width: 390, height: 842 })
  await p.getByRole('tab', { name: '网站', exact: true }).click()
  await p.locator('.website-row').first().waitFor()
  await p.getByRole('link', { name: /文件服务/ }).click()
  await p.locator('.check-log').waitFor()
  assert(!(await p.locator('body').innerText()).includes('files.example.org'))
  const firstTime = await p.locator('.check-log time').first().innerText()
  for (let page = 2; page <= 5; page++) {
    await p.getByRole('button', { name: '下一页' }).click()
    await visible(`第 ${page} 页`)
    await p.locator('.check-log time').first().waitFor()
  }
  assert.notEqual(await p.locator('.check-log time').first().innerText(), firstTime)
  await p.getByRole('button', { name: '上一页' }).click()
  await visible('第 4 页')
  const latestPage = () =>
    p.waitForResponse((res) => {
      const url = new URL(res.url())
      return (
        url.pathname.includes('/api/public/websites/') &&
        url.searchParams.has('trend') &&
        res.status() === 200
      )
    })
  await Promise.all([latestPage(), p.getByRole('button', { name: '最新', exact: true }).click()])
  await visible('第 1 页')
  await p.route(
    '**/api/public/websites/*?**before=*',
    (route) =>
      route.fulfill({
        status: 409,
        json: { error: 'page_expired', message: '检查记录已变化，请返回最新记录' },
      }),
    { times: 1 },
  )
  for (let i = 0; i < 4; i++) await p.getByRole('button', { name: '下一页' }).click()
  await visible('检查记录已变化，请返回最新记录')
  await Promise.all([latestPage(), p.getByRole('button', { name: '最新', exact: true }).click()])
  await visible('第 1 页')
  console.log('OK expired website cursors fetch a new first page immediately')
  await p.getByRole('radio', { name: '1 小时', exact: true }).click()
  await p.getByRole('button', { name: '下一页' }).waitFor({ state: 'hidden' })
  await p.locator('.check-log time').first().waitFor()
  console.log(
    'OK mobile website log pages cross a server cursor, return to latest and follow the selected hours',
  )
  await p.getByRole('tab', { name: '节点', exact: true }).click()
  await p.locator('.machine-row').first().waitFor()
  const online = p.getByRole('radio', { name: '在线', exact: true })
  await online.click()
  const cpu = p.getByRole('radio', { name: 'CPU', exact: true })
  await cpu.click()
  await p.setViewportSize({ width: 1100, height: 842 })
  await p.getByRole('radio', { name: '网站', exact: true }).waitFor()
  assert(await online.isChecked())
  assert(await cpu.isChecked())
  assert.equal(await p.locator('.mobile-dock').count(), 0)
  await p.setViewportSize({ width: 390, height: 842 })
  await p.getByRole('tab', { name: '节点', selected: true }).waitFor()
  assert(await online.isChecked())
  assert(await cpu.isChecked())
  console.log('OK public filters survive both navigation layout changes without a hidden dock')
  assert(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await ctx.setOffline(true)
  await p.waitForFunction(() => document.querySelector('.connection')?.dataset.link === 'offline')
  await ctx.setOffline(false)
  await p.waitForFunction(() => document.querySelector('.connection')?.dataset.link === 'live')
  await p.getByRole('tab', { name: '总览', exact: true }).click()
  await visible('网络速率')
  console.log('OK public scope, keyboard trends, mobile bar, redaction and reconnect')
} finally {
  await finish()
}
