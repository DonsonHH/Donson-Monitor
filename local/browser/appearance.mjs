import { strict as assert } from 'node:assert'
import { context, origin, finish, state } from './fixture.mjs'

const ctx = await context(2278, 1237, 'dark', 'no-preference')
const tab = await ctx.newPage()
const choice = (page, name) => page.getByRole('radio', { name, exact: true })
const theme = async (page, expected) => {
  await page.locator(`html[data-theme="${expected}"]`).waitFor()
}
async function hitTarget(control) {
  await control.click({ trial: true })
  assert(
    await control.evaluate((el) => {
      const { left, top, width, height } = el.getBoundingClientRect()
      return (
        width >= 28 &&
        height >= 28 &&
        el.contains(document.elementFromPoint(left + width / 2, top + height / 2))
      )
    }),
  )
}
const panelVisible = async (control) => {
  await control.waitFor()
  await control.page().waitForFunction(
    (el) => {
      const { left, top, width, height } = el.getBoundingClientRect()
      if (
        width < 8 ||
        height < 8 ||
        !el.contains(document.elementFromPoint(left + width / 2, top + height / 2))
      )
        return false
      for (let ancestor = el; ancestor; ancestor = ancestor.parentElement) {
        if (Number(getComputedStyle(ancestor).opacity) < 0.8) return false
      }
      return true
    },
    await control.elementHandle(),
  )
}
try {
  await tab.goto(origin, { waitUntil: 'domcontentloaded' })
  await tab.locator('.connection[data-link=live]').waitFor()
  await theme(tab, 'dark')
  const auto = choice(tab, '跟随系统')
  await hitTarget(auto)
  assert(await auto.isChecked())
  await choice(tab, '浅色').click()
  await theme(tab, 'light')
  await choice(tab, '浅色').press('ArrowRight')
  await theme(tab, 'dark')
  await tab.emulateMedia({ colorScheme: 'light' })
  await auto.click()
  await theme(tab, 'light')
  await tab.emulateMedia({ colorScheme: 'dark' })
  await theme(tab, 'dark')
  console.log('OK direct theme choices, keyboard navigation and system updates')
  const other = await ctx.newPage()
  await other.goto(origin + '/admin', { waitUntil: 'domcontentloaded' })
  await choice(other, '浅色').click()
  await theme(tab, 'light')
  await theme(other, 'light')
  await tab.bringToFront()
  await tab.reload({ waitUntil: 'domcontentloaded' })
  await theme(tab, 'light')
  assert(await choice(tab, '浅色').isChecked())
  for (const w of [2278, 1024, 820, 801, 768, 390, 320]) {
    await tab.setViewportSize({ width: w, height: 850 })
    await hitTarget(choice(tab, '深色'))
    await hitTarget(tab.getByRole('link', { name: '管理', exact: true }))
    await hitTarget(tab.getByRole('button', { name: '连接详情' }))
    assert(await tab.evaluate(() => document.getElementById('viewport').scrollWidth <= innerWidth))
  }
  await tab.getByRole('button', { name: '连接详情' }).click()
  await panelVisible(tab.getByRole('button', { name: '重新连接', exact: true }))
  await tab.keyboard.press('Escape')
  const connection = tab.getByRole('button', { name: '连接详情', exact: true })
  await tab.getByRole('button', { name: '重新连接', exact: true }).waitFor({ state: 'hidden' })
  await connection.focus()
  await connection.press('Enter')
  await panelVisible(tab.getByRole('button', { name: '重新连接', exact: true }))
  const nextSocket = tab.waitForEvent('websocket')
  await tab.getByRole('button', { name: '重新连接', exact: true }).click()
  await nextSocket
  await tab.locator('.connection[data-link=live]').first().waitFor()
  console.log('OK the connection control can reopen by keyboard and initiate a fresh live connection')
  console.log('OK appearance persists across tabs, and header buttons stay usable at all widths')
  await other.bringToFront()
  await other.getByLabel('账号', { exact: true }).fill(state.username)
  await other.getByLabel('密码', { exact: true }).fill(state.password)
  await other.getByLabel('密码', { exact: true }).press('Enter')
  await other.locator('.machine-row').first().waitFor()
  const menu = other.getByRole('button', { name: '账号菜单' })
  await hitTarget(menu)
  await menu.click()
  const security = other.getByRole('menuitem', { name: '账号与安全' })
  await panelVisible(security)
  await security.click()
  await other.getByRole('heading', { name: '登录与密码' }).waitFor()
  console.log('OK the account menu is painted, hit-testable and navigates to security')
} finally {
  await finish()
}
