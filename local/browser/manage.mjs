import { origin, context, login, finish } from './fixture.mjs'

import { strict as assert } from 'node:assert'
const c = await context(1336, 900, 'light', 'reduce', 'America/Los_Angeles')
const p = await c.newPage()
p.setDefaultTimeout(7000)
let last = ''
const report = async (text) => console.log('OK', text)
const find = (role, name) => p.getByRole(role, { name, exact: true })
const button = (name) => find('button', name).click(),
  link = (name) => find('link', name).click(),
  field = (label, value) => p.getByLabel(label, { exact: true }).fill(value),
  tab = (name) => find('radio', name).click(),
  heading = (name) => p.getByRole('heading', { name, exact: true }).waitFor(),
  visible = (text) => p.getByText(text, { exact: true }).first().waitFor()
const api = async (path) => {
  const reply = await c.request.get(origin + path)
  assert.equal(reply.status(), 200)
  return reply.json()
}
const action = async (name, url, status = 200) => {
  const reply = p.waitForResponse(
    (r) => r.request().method() !== 'GET' && new URL(r.url()).pathname.endsWith(url),
    { timeout: 12000 },
  )
  await button(name)
  const response = await reply
  assert.equal(response.status(), status, `expected ${status} for ${url}, got ${response.status()}`)
  return response.json()
}
const pick = async (label, value) => {
  const combo = p.getByRole('combobox', { name: label })
  await combo.click()
  await find('option', value).click()
  await p.waitForTimeout(380)
}
const del = async (label, url) => {
  await button(label)
  const box = p.getByRole('alertdialog')
  await box.waitFor()
  const slider = box.getByRole('slider', { name: new RegExp(label) }).first()
  await slider.waitFor()
  const r = p.waitForResponse(
    (r) => r.request().method() !== 'GET' && new URL(r.url()).pathname.endsWith(url),
  )
  await slider.focus()
  await p.keyboard.down('Space')
  await p.waitForTimeout(1450)
  await p.keyboard.up('Space')
  const response = await r
  assert.equal(response.status(), 200)
  await box.waitFor({ state: 'hidden' })
  return response.json()
}
try {
  await login(p)
  await p.locator('.machine-row').first().waitFor()
  await report('login')
  await link('添加')
  await field('节点名称', '测试节点')
  for (const width of [390, 820, 760, 1440]) {
    await p.setViewportSize({ width, height: 850 })
    await p.waitForTimeout(180)
    assert.equal(await p.getByLabel('节点名称', { exact: true }).inputValue(), '测试节点')
  }
  await report('draft survives screen rotation and changes between navigation layouts')
  await field('所在地区', 'US')
  await field('私有备注', 'do-not-publish-this-note')
  await tab('流量')
  await field('每月重置日', '9')
  await pick('流量统计', '仅限制带宽')
  await field('带宽上限', '2.5')
  await pick('带宽单位', 'Gbps')
  await tab('计费')
  await field('价格', '9.25')
  await tab('基本')
  const result = await action('创建节点', '/admin/nodes')
  assert.ok(result.token)
  assert.equal(result.client.traffic_limit_type, 'bandwidth:2.5Gbps')
  last = result.client.uuid
  await visible('节点密钥 · 只显示一次')
  const nodes = await api('/api/public/bootstrap')
  assert(!JSON.stringify(nodes).includes(last))
  await link('查看节点')
  await heading('测试节点')
  await visible('2.5 Gbps')
  await report('create hidden, one-time credential, inspect')
  const rotated = await del('轮换密钥', '/nodes/' + last + '/rotate')
  await visible('节点密钥 · 只显示一次')
  assert(rotated.token && rotated.token !== result.token)
  await link('查看节点')
  await heading('测试节点')
  assert.equal(await find('button', '复制节点密钥').count(), 0)
  assert(!(await p.locator('body').innerText()).includes(rotated.token))
  await report('rotation ends one-time display on the same node route')
  // A legacy expiry was saved at midnight in China. Editing it from the
  // Americas must use the same calendar date as the detail and alerts.
  const seeded = await c.request.patch(origin + '/api/admin/nodes/' + last, {
    headers: { Origin: origin, 'X-CSRF-Token': (await api('/api/session')).csrf },
    data: { expired_at: '2030-03-15T00:00:00+08:00' },
  })
  assert.equal(seeded.status(), 200)
  await p.reload()
  await visible('2030/03/15')
  await link('编辑')
  await tab('计费')
  const day = p.getByRole('spinbutton').and(p.locator('[aria-valuemax="31"]'))
  await day.waitFor()
  assert.equal(await day.getAttribute('aria-valuenow'), '15')
  await day.press('ArrowUp')
  await action('保存', '/nodes/' + last)
  await visible('2030/03/16')
  const overview = await api('/api/admin/overview')
  assert.equal(overview.clients.find((n) => n.uuid === last).expired_at, '2030-03-15T16:00:00.000Z')
  await report('legacy expiry reads, edits and saves the same China calendar day across time zones')
  await link('编辑')
  await field('节点名称', '重命名')
  await p.getByText('仅管理员可见', { exact: true }).click()
  await action('保存', '/nodes/' + last)
  await heading('重命名')
  const published = await api('/api/public/bootstrap')
  assert(published.clients.find((n) => n.uuid === last))
  assert(!JSON.stringify(published).includes('do-not-publish-this-note'))
  await report('edit node and change projection')
  await link('节点')
  await button('调整顺序')
  await button('下移')
  await action('保存', '/nodes/order')
  await p.locator('.machine-row').first().waitFor()
  await report('reorder nodes')
  await button('批量调整可见性')
  await visible('调整可见范围')
  await p.getByText('重命名', { exact: true }).first().click()
  await action('应用到 1 台', '/nodes/visibility')
  await p.locator('.machine-row').first().waitFor()
  await report('batch privacy')
  await tab('网站')
  await link('添加')
  await field('网站名称', '测试网站')
  await field('目标地址', 'https://qa.example.org/check')
  await tab('判定')
  await field('请求超时（秒）', '8')
  await tab('探针')
  await pick('检查位置', '指定探针')
  await p.getByText('SGP-01', { exact: true }).first().click()
  const web = await action('添加监测', '/admin/websites')
  await heading('测试网站')
  assert(!(await api('/api/public/websites')).websites.some((s) => s.id === web.id))
  await report('add private website + assign probe')
  await link('编辑')
  await field('网站名称', '监测目标')
  await action('保存', '/websites/' + web.id)
  await heading('监测目标')
  await tab('过往')
  await visible('没有检查记录')
  await tab('当前')
  await report('edit and past website checks')
  const toggle = async () => {
    const done = p.waitForResponse(
      (r) => r.request().method() === 'PATCH' && r.url().endsWith('/websites/' + web.id),
    )
    await p.getByText('启用监测', { exact: true }).click()
    const r = await done
    assert.equal(r.status(), 200)
    await p.waitForTimeout(550)
  }
  await toggle()
  await visible('已暂停')
  await toggle()
  await action('立即直检', '/websites/' + web.id + '/check', 409)
  await report('pause, resume, sandbox outbound blocked')
  const headers = { Origin: origin, 'X-CSRF-Token': (await api('/api/session')).csrf }
  for (let i = 1; i <= 20; i++) {
    const response = await c.request.post(origin + '/api/admin/websites', {
      headers,
      data: {
        name: `任务 ${i}`,
        url: `https://capacity.example.org/${i}`,
        hidden: true,
        agent_probe_mode: 'selected',
        agent_probe_clients: web.agent_probe_clients,
      },
    })
    assert.equal(response.status(), 200)
  }
  await link('网站')
  const limited = p.getByRole('link', { name: /任务 20.*未分配探针/ })
  await limited.click()
  await heading('任务 20')
  await p.getByText(/每个探针最多检查 20 个网站/).waitFor()
  await report('probe capacity visible in the website list and detail')
  await tab('连通')
  await link('添加')
  await field('任务名称', '测试线路')
  await field('检查目标', 'qa.example.org')
  const ping = await action('保存', '/admin/ping')
  await heading('测试线路')
  await link('编辑')
  await field('检查目标', 'www.example.org')
  const changed = await action('保存', '/ping/' + ping.task.id)
  assert.notEqual(changed.task.id, ping.task.id)
  await heading('测试线路')
  await link('连通性')
  await tab('已归档')
  await visible('测试线路')
  await report('create + retarget ping; retained archive')
  await tab('告警')
  await heading('通知渠道')
  await tab('离线')
  await heading('节点离线')
  await p.getByText('离线时通知', { exact: true }).click()
  await field('离线宽限（秒）', '720')
  await action('保存规则', '/alerts/offline')
  await visible('720 秒')
  await tab('到期')
  await p.getByText('到期前通知', { exact: true }).click()
  await field('提前天数', '12')
  await action('保存规则', '/alerts/expiry')
  await visible('提前 12 天')
  await report('offline and expiry rule')
  await tab('负载')
  await link('添加规则')
  await field('规则名称', '忙碌时通知')
  const load = await action('保存', '/alerts/load')
  await visible('忙碌时通知')
  await report('load rule')
  await tab('设置')
  await heading('站点信息')
  await field('站点名称', '测试面板')
  await action('保存设置', '/admin/settings')
  await p.waitForTimeout(320)
  assert.equal((await api('/api/public/bootstrap')).settings.site_title, '测试面板')
  await field('站点名称', 'Donson Monitor')
  await action('保存设置', '/admin/settings')
  await report('site display settings')
  await tab('采样')
  await tab('容量')
  await field('历史行数上限', '650000')
  await action('保存设置', '/admin/settings')
  assert.equal((await api('/api/admin/settings')).values.record_high_watermark_rows, '650000')
  await report('record capacity')
  await tab('审计')
  await heading('审计记录')
  await p.locator('.journal article').first().waitFor()
  await tab('运行')
  await heading('运行状态')
  await report('audit and live system state')
  await tab('安全')
  await heading('登录与密码')
  await tab('双重验证')
  await p.getByText('更换手机前要准备什么？').first().click()
  await p
    .getByText(/先保存可用的恢复码/)
    .first()
    .waitFor()
  await report('security and accordion')
  await tab('告警')
  await tab('负载')
  await p.getByText('忙碌时通知', { exact: true }).click()
  await del('移除规则', '/alerts/load/' + load.id)
  await report('deliberate deletion')
  await button('账号菜单')
  await p.getByRole('menuitem', { name: /退出/ }).click()
  await heading('网络速率')
  assert(!(await api('/api/session')).authenticated)
  await report('logout')
} finally {
  await finish()
}
