import test from 'node:test'
import assert from 'node:assert/strict'
import { websiteOutcome, checkDuration } from './websiteOutcome.ts'

test('explain failures on the row even when no HTTP response was accepted', () => {
  const down = {status: 'down', last_status_code: null, last_latency_ms: 10023}
  assert.equal(websiteOutcome({...down,last_effective_reason:'timeout'}), '检测超时')
  assert.equal(websiteOutcome({...down,last_effective_reason:'unsafe_redirect'}), '跳转受限')
  assert.equal(websiteOutcome({...down,last_effective_reason:'unsafe_host'}), '地址受限')
  assert.equal(websiteOutcome({...down,last_effective_reason:'dns_error'}), 'DNS 失败')
  assert.equal(websiteOutcome({...down,last_raw_status_code:503}), 'HTTP 503')
  assert.equal(websiteOutcome({...down,method:'TCP',last_effective_reason:'network_error'}), '连接失败')
  assert.equal(websiteOutcome({...down,last_effective_reason:'https://sensitive.example.org'}), '检测失败')
  assert.equal(websiteOutcome({...down,last_effective_reason:'constructor'}), '检测失败')
})
test('pending, paused and valid zero latency must not inherit stale failures', () => {
  for (const status of ['pending','paused','up']) {
    assert.equal(websiteOutcome({status,last_effective_reason:'timeout',last_status_code:503}), null)
  }
  assert.equal(checkDuration(null),'—')
  assert.equal(checkDuration(undefined),'—')
  assert.equal(checkDuration(0),'0 ms')
})
