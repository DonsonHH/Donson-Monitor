import { test } from 'node:test'
import assert from 'node:assert/strict'
import { deliver } from '../native/checks/delivery.mjs'

const config = {
  notification_method: 'webhook',
  webhook_url: 'https://hooks.example.org/notify',
  webhook_format: 'generic',
}
const event = {
  title: '节点离线',
  body: '样例节点离线\n请检查「主机」',
  action: 'offline_notify',
  name: '合成样例',
  time: new Date().toISOString(),
}
function transport(reply = { status: 200, body: '{}' }) {
  const calls = []
  return {
    calls,
    lookup: async () => [{ address: '8.8.4.4', family: 4 }],
    request: async (packet) => {
      calls.push(packet)
      return reply
    },
  }
}

test('delivery requires an enabled complete channel, pinned public DNS and an affirmative outcome', async () => {
  const fake = transport()
  for (const broken of [
    {},
    { ...config, notification_method: 'none' },
    { ...config, webhook_url: 'http://example.org/' },
    { ...config, webhook_url: 'https://127.0.0.1/' },
    { ...config, webhook_url: 'https://self.example.org/dead-loop' },
    { notification_method: 'telegram', telegram_bot_token: '123:test' },
  ]) {
    assert.equal(await deliver(broken, event, { ...fake, origin: 'https://self.example.org' }), false)
  }
  assert.equal(fake.calls.length, 0)
  assert.equal(
    await deliver(config, event, { ...fake, lookup: async () => [{ address: '127.0.0.1' }] }),
    false,
  )
  assert.equal(fake.calls.length, 0)
  assert.equal(await deliver({ ...config, webhook_secret: 'synthetic-value' }, event, fake), true)
  assert.equal(fake.calls.length, 1)
  assert.equal(fake.calls[0].destination.address, '8.8.4.4')
  assert.match(fake.calls[0].headers['X-CFVM-Signature'], /^sha256=[a-f0-9]{64}$/)
  assert.ok(!fake.calls[0].body.includes('synthetic-value'))
  const redirect = transport({ status: 302, location: 'https://other.example.org' })
  assert.equal(await deliver(config, event, redirect), false)
  assert.equal(redirect.calls.length, 1)
})

test('channel acknowledgements, custom escaping and retry budgets stay distinct', async () => {
  for (const [format, good, bad] of [
    ['feishu', { code: 0 }, { code: 2 }],
    ['dingtalk', { errcode: '0' }, { errcode: 1 }],
    ['wecom', { errcode: 0 }, { errcode: 400 }],
  ]) {
    for (const [payload, expected] of [
      [good, true],
      [bad, false],
    ]) {
      const fake = transport({ status: 200, body: JSON.stringify(payload) })
      assert.equal(await deliver({ ...config, webhook_format: format }, event, fake), expected, format)
    }
  }
  const tg = { notification_method: 'telegram', telegram_bot_token: '123:demo', telegram_chat_id: 'demo' }
  assert.equal(await deliver(tg, event, transport({ status: 200, body: '{"ok":false}' })), false)
  assert.equal(await deliver(tg, event, transport({ status: 200, body: '{"ok":true}' })), true)
  const custom = { ...config, webhook_format: 'custom', webhook_body_template: '{"x":"{{message}}"}' }
  const fake = transport()
  assert.equal(
    await deliver({ ...custom, webhook_headers_json: '{"Host":"bad.example.org"}' }, event, fake),
    false,
  )
  assert.equal(fake.calls.length, 0)
  assert.equal(await deliver(custom, event, fake), true)
  assert.equal(JSON.parse(fake.calls[0].body).x, event.body)
  const rejected = transport({ status: 429 })
  assert.equal(await deliver({ ...config, webhook_retry_count: '3' }, event, rejected), false)
  assert.equal(rejected.calls.length, 3)
})

test('SMTP upgrades before any credentials, checks server replies, and refuses insecure fallback', async () => {
  const smtp = {
    notification_method: 'email',
    email_smtp_host: 'smtp.example.org',
    email_smtp_port: '587',
    email_smtp_username: 'user',
    email_smtp_password: 'test-only',
    email_smtp_from_address: 'from@example.org',
    email_smtp_recipients: 'to@example.org;more@example.org',
    email_smtp_security: 'starttls',
    email_smtp_auth_method: 'plain',
  }
  let tls = false,
    closed = false,
    recipientCount = 0,
    authenticated = false
  const valid = {
    ...transport(),
    openMail: async ({ destination, secure, host }) => {
      assert.equal(destination.address, '8.8.4.4')
      assert.equal(secure, false)
      assert.equal(host, 'smtp.example.org')
      return {
        close() {
          closed = true
        },
        async startTls() {
          tls = true
        },
        async exchange(line) {
          if (line === null) return { code: 220, text: 'ok' }
          if (line.startsWith('EHLO'))
            return { code: 250, text: tls ? '250 AUTH PLAIN' : '250-hello\r\n250 STARTTLS' }
          if (line === 'STARTTLS') return { code: 220, text: 'go' }
          assert.ok(tls)
          if (line.startsWith('AUTH PLAIN')) {
            authenticated = true
            return { code: 235, text: 'ok' }
          }
          if (line.startsWith('RCPT TO:')) recipientCount++
          if (line === 'DATA') return { code: 354, text: 'ok' }
          return { code: 250, text: 'ok' }
        },
      }
    },
  }
  assert.equal(await deliver(smtp, event, valid), true)
  assert.ok(tls && authenticated && closed)
  assert.equal(recipientCount, 2)
  const commands = []
  const plain = {
    ...transport(),
    openMail: async () => ({
      close() {},
      exchange: async (line) => {
        commands.push(line)
        return { code: line ? 250 : 220, text: '250 AUTH PLAIN' }
      },
    }),
  }
  assert.equal(await deliver(smtp, event, plain), false)
  assert.equal(commands.length, 2)
  assert.equal(
    await deliver(
      { ...smtp, email_smtp_from_address: 'from@example.org\r\nBcc: injected@example.org' },
      event,
      valid,
    ),
    false,
  )
})
