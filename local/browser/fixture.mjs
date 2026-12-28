import { chromium } from 'playwright'
import { strict as assert } from 'node:assert'
import { readFile } from 'node:fs/promises'
const statePath = new URL('../../.monitor-preview/preview-state.json', import.meta.url)
export const state = JSON.parse(await readFile(statePath, 'utf8'))
export const origin = state.origin
assert.match(origin, /^http:\/\/127\.0\.0\.1:\d{4,5}$/)
const result = await fetch(origin + '/api/public/bootstrap', { redirect: 'error' })
assert.equal(result.headers.get('x-monitor-mode'), 'preview')
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || undefined,
  args:
    process.env.MONITOR_TEST_GPU === '1'
      ? ['--enable-gpu']
      : process.env.MONITOR_TEST_GPU === 'software'
        ? ['--enable-unsafe-swiftshader', '--use-angle=swiftshader']
        : ['--disable-webgl', '--disable-gpu'],
})
const faults = []
export async function context(
  width = 1440,
  height = 920,
  theme = 'light',
  reduced = 'reduce',
  timezoneId = 'Asia/Shanghai',
) {
  const ctx = await browser.newContext({
    viewport: { width, height },
    colorScheme: theme,
    reducedMotion: reduced,
    locale: 'zh-CN',
    timezoneId,
    serviceWorkers: 'block',
  })
  ctx.setDefaultTimeout(12000)
  // A full document navigation tears down the previous graphics context.
  // Leave ordinary input and API deadlines independent of the driver.
  if (process.env.MONITOR_TEST_GPU === '1') ctx.setDefaultNavigationTimeout(35000)
  await ctx.route('**/*', (r) => {
    const u = new URL(r.request().url())
    if (u.origin === origin || ['data:', 'blob:'].includes(u.protocol)) return r.continue()
    faults.push('external connection')
    return r.abort()
  })
  ctx.on('page', (p) => {
    p.on('pageerror', () => faults.push('script error'))
    p.on('response', (r) => {
      if (r.status() >= 500) faults.push(`HTTP ${r.status()}`)
    })
  })
  return ctx
}
export async function login(page) {
  const link = page.getByRole('link', { name: '管理', exact: true })
  if (page.url() === origin + '/') await link.click()
  else await page.goto(origin + '/admin', { waitUntil: 'domcontentloaded' })
  await page.getByRole('heading', { name: '管理员登录' }).waitFor()
  await page.getByLabel('账号', { exact: true }).fill(state.username)
  const password = page.getByLabel('密码', { exact: true })
  await password.fill(state.password)
  await password.press('Enter')
  await page.getByRole('link', { name: '添加', exact: true }).waitFor()
}
export async function finish() {
  await browser.close()
  assert.deepEqual(faults, [])
}
