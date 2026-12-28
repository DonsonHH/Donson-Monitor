import { context, origin, finish } from './fixture.mjs'
import assert from 'node:assert/strict'

const browser = await context(390, 844, 'dark')
const page = await browser.newPage()
try {
  const response = await browser.request.get(origin + '/api/public/bootstrap')
  const { clients } = await response.json()
  const node = clients[0].uuid
  let empty = false
  await page.route('**/api/public/nodes/*/history?**', async (route) => {
    const samples = [-7, -4, null, 0, 6].map((temp, i) => ({
      time: new Date(Date.now() - (6 - i) * 60000).toISOString(),
      cpu: 0,
      temp,
    }))
    await route.fulfill({
      json: {
        samples: empty ? [] : samples,
        pings: [
          {
            id: 1,
            name: '测试线路',
            type: 'tcp',
            interval_sec: 60,
            mean_ms: null,
            count: empty ? 0 : samples.length,
            lost: empty ? 0 : samples.length,
            points: empty ? [] : samples.map(({ time }) => ({ time, value: -1 })),
          },
        ],
      },
    })
  })
  await page.goto(`${origin}/nodes/${encodeURIComponent(node)}`)
  await page.getByText('丢包 100%', { exact: true }).waitFor()
  const link = page.locator('.history-chart').last()
  assert((await link.innerText()).includes('全部丢包'), 'All-loss periods must not appear to be unmeasured')
  await page.getByRole('radio', { name: '温度', exact: true }).click()
  const plot = page.locator('.plot-frame').first()
  await plot.focus()
  await plot.press('Home')
  await plot.getByText('-7 °C', { exact: true }).waitFor()
  const x = await plot.locator('.tracker i').evaluate((el) => el.getBoundingClientRect().y)
  await plot.press('ArrowRight')
  await plot.getByText('-4 °C', { exact: true }).waitFor()
  const y = await plot.locator('.tracker i').evaluate((el) => el.getBoundingClientRect().y)
  assert(y < x, 'Below-zero temperatures must retain their distinct positions')
  await plot.press('ArrowRight')
  await plot.locator('.plot-tip b').getByText('—', { exact: true }).waitFor()
  await plot.press('ArrowRight')
  await plot.getByText('0 °C', { exact: true }).first().waitFor()
  assert.equal(await plot.locator('path[stroke]').count(), 2, 'Missing readings must break the line')
  await plot.press('Escape')
  empty = true
  await page.getByRole('radio', { name: '1 小时', exact: true }).first().click()
  await link.getByText('这段时间没有采样', { exact: true }).waitFor()
  assert.equal(await page.getByText(/全部丢包/).count(), 0)
  console.log('OK negative and zero readings, missing samples, 100% loss and an empty time range')
} finally {
  await finish()
}
