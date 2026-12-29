import { strict as assert } from 'node:assert'
import { context, origin, state, finish } from './fixture.mjs'

const ctx = await context(1240, 820, 'dark', 'reduce')
const endpoint = origin + '/api/admin/settings'
const subtitle = (page) => page.getByLabel('副标题', { exact: true })
const save = (page) => page.getByRole('button', { name: '保存设置', exact: true })
const snapshot = async () => {
  const r = await ctx.request.get(endpoint)
  assert.equal(r.status(), 200)
  return (await r.json()).values.site_subtitle
}
const submit = async (page, status) => {
  const [reply] = await Promise.all([
    page.waitForResponse((r) => r.url() === endpoint && r.request().method() === 'PATCH'),
    save(page).click(),
  ])
  assert.equal(reply.status(), status)
  await reply.finished()
}
async function openEditor() {
  const page = await ctx.newPage()
  await page.goto(origin + '/admin/settings/site', { waitUntil: 'domcontentloaded' })
  await subtitle(page).waitFor()
  return page
}
try {
  const signedIn = await ctx.request.post(origin + '/api/login', {
    headers: { Origin: origin },
    data: { username: state.username, password: state.password },
  })
  assert.equal(signedIn.status(), 200)
  const original = await snapshot()
  const a = await openEditor()
  const b = await openEditor()
  const concurrent = original + ' D'
  const first = original + ' A'
  const second = original + ' B'
  await subtitle(a).fill(first)
  await subtitle(b).fill('Other edit')
  await submit(a, 200)
  await a.getByRole('button', { name: '还原草稿' }).waitFor({ state: 'hidden' })
  await subtitle(a).fill(second)
  // Do not let Playwright's automatic click retry hide a swallowed second press.
  await save(a).waitFor({ timeout: 800 })
  assert(await save(a).isEnabled())
  await submit(a, 200)
  assert.equal(await snapshot(), second)
  console.log('OK a new edit can be saved during the previous success indication')
  await submit(b, 409)
  const reload = b.getByRole('button', { name: '重新载入' })
  await reload.waitFor()
  assert.equal(await subtitle(b).inputValue(), 'Other edit')
  assert.equal(await snapshot(), second)
  await b.route(endpoint, (route) => route.abort(), { times: 1 })
  await reload.click()
  await b.getByText('重新载入失败，已保留草稿。', { exact: true }).waitFor()
  assert.equal(await subtitle(b).inputValue(), 'Other edit')
  await reload.click()
  await b.getByRole('alert').filter({ hasText: /草稿/ }).waitFor({ state: 'detached' })
  assert.equal(await subtitle(b).inputValue(), second)
  assert(await save(b).isDisabled())
  console.log('OK a conflicting tab keeps its draft until the current revision is loaded')
  let count = 0
  let resume
  const held = new Promise((resolve) => (resume = resolve))
  await b.route(endpoint, async (route) => {
    if (route.request().method() !== 'PATCH') return route.continue()
    count++
    await held
    await route.continue()
  })
  const slow = original + ' C'
  await subtitle(b).fill(slow)
  const waiting = b.waitForRequest((r) => r.url() === endpoint && r.method() === 'PATCH')
  const submitted = submit(b, 200)
  try {
    await waiting
    const saving = b.getByRole('button', { name: /保存设置/ }).filter({ hasText: '保存中' })
    await saving.waitFor({ timeout: 2000 })
    assert(await subtitle(b).isDisabled())
    assert(await saving.isDisabled())
  } finally {
    resume()
    await submitted
  }
  assert.equal(count, 1)
  assert.equal(await snapshot(), slow)
  await b.unroute(endpoint)
  await subtitle(b).fill(original)
  await b.route(endpoint, (route) => route.abort(), { times: 1 })
  await Promise.all([b.waitForEvent('requestfailed', (r) => r.url() === endpoint), save(b).click()])
  await save(b).waitFor()
  assert.equal(await subtitle(b).inputValue(), original)
  assert.equal(await snapshot(), slow)
  await submit(b, 200)
  assert.equal(await snapshot(), original)
  console.log('OK slow settings writes lock the draft, and failed saves can be retried')
  const session = origin + '/api/session'
  const check = async () => b.evaluate(() => window.dispatchEvent(new Event('session-check')))
  const loseSessionCheck = async () => {
    await b.route(session, (route) => route.abort())
    await check()
    await b.getByRole('button', { name: '重新加载' }).waitFor()
    assert.equal(await b.locator('.admin-layout').count(), 0)
    await b.unroute(session)
  }
  await subtitle(b).fill('Unsaved local change')
  await loseSessionCheck()
  await b.getByRole('button', { name: '重新加载' }).click()
  await subtitle(b).waitFor()
  assert.equal(await subtitle(b).inputValue(), 'Unsaved local change')
  assert(await save(b).isEnabled())
  await loseSessionCheck()
  await subtitle(a).fill(concurrent)
  await submit(a, 409)
  await a.getByRole('button', { name: '重新载入' }).click()
  await a.getByRole('alert').filter({ hasText: /草稿/ }).waitFor({ state: 'detached' })
  await subtitle(a).fill(concurrent)
  await submit(a, 200)
  await b.evaluate(() => window.dispatchEvent(new Event('online')))
  await reload.waitFor()
  assert.equal(await subtitle(b).inputValue(), 'Unsaved local change')
  assert(await save(b).isDisabled())
  await reload.click()
  await b.getByRole('alert').filter({ hasText: /草稿/ }).waitFor({ state: 'detached' })
  assert.equal(await subtitle(b).inputValue(), concurrent)
  await subtitle(b).fill(original)
  await submit(b, 200)
  console.log(
    'OK rechecking a session hides the console and recovers the same draft with its original revision',
  )
  await b.goto(origin + '/admin/alerts/channels', { waitUntil: 'domcontentloaded' })
  const pick = async (name) => {
    await b.getByRole('combobox', { name: '发送方式' }).click()
    await b.getByRole('option', { name, exact: true }).click()
  }
  const rounds = b.getByLabel('离线确认轮数', { exact: true })
  const token = b.getByLabel('机器人令牌', { exact: true })
  await pick('Telegram')
  await rounds.fill('8')
  await token.fill('temporary-test-only')
  await pick('邮件')
  assert.equal(await rounds.inputValue(), '8')
  await pick('Telegram')
  assert.equal(await token.inputValue(), '')
  await token.fill('temporary-test-only')
  await loseSessionCheck()
  await check()
  await token.waitFor()
  assert.equal(await rounds.inputValue(), '8')
  assert.equal(await token.inputValue(), '')
  assert(
    !(await b.evaluate(() => JSON.stringify([localStorage, sessionStorage]))).includes('temporary-test-only'),
  )
  await loseSessionCheck()
  await ctx.clearCookies()
  await check()
  await b.getByRole('heading', { name: '管理员登录' }).waitFor()
  const signAgain = await ctx.request.post(origin + '/api/login', {
    headers: { Origin: origin },
    data: { username: state.username, password: state.password },
  })
  assert.equal(signAgain.status(), 200)
  await check()
  await b.getByRole('combobox', { name: '发送方式' }).waitFor()
  assert.equal(await rounds.count(), 0)
  assert(await save(b).isDisabled())
  console.log(
    'OK switching channels keeps shared edits, drops secrets, and clears the draft after revocation',
  )
  await pick('Telegram')
  await token.fill('pending-test-only')
  const replacement = await ctx.request.post(origin + '/api/login', {
    headers: { Origin: origin },
    data: { username: state.username, password: state.password },
  })
  assert.equal(replacement.status(), 200)
  await check()
  await token.waitFor({ state: 'detached' })
  await save(b).waitFor()
  assert(await save(b).isDisabled())
  console.log('OK replacing a session without a broadcast cannot inherit the previous form')
  // The owner of a rejected write must still discard its private editor.
  await b.route('**/api/session', (route) => route.fulfill({ json: { authenticated: false } }), { times: 1 })
  await b.route(endpoint, (route) => route.fulfill({ status: 401, json: { error: 'unauthorized' } }), {
    times: 1,
  })
  await pick('Webhook')
  await submit(b, 401)
  await b.getByRole('heading', { name: '管理员登录' }).waitFor()
  assert.equal(await b.getByRole('combobox', { name: '发送方式' }).count(), 0)
  console.log('OK a denied write from the current session hides private settings')
} finally {
  await finish()
}
