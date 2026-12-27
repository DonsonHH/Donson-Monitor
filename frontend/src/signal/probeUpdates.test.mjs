import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { mergeWebsite, coalesceWebsiteReads } from './probeUpdates.ts'
test('scope-specific fields do not survive a new target or a disabled policy', () => {
  const site = {
    id: 1,
    url: 'https://alpha.example.com',
    agent_probe_mode: 'country_auto',
    agent_probe_status_enabled: true,
    probe_priority: true,
    probe_expires_at: '2026-01-01',
    fallback_check: { ok: false },
  }
  assert.equal(mergeWebsite(site, { hidden: true }).probe_priority, true)
  assert.equal(mergeWebsite(site, { ...site, hidden: true }).fallback_check.ok, false)
  for (const delta of [
    { url: 'https://beta.example.com' },
    { ...site, agent_probe_mode: 'off' },
    { ...site, agent_probe_status_enabled: false },
    { enabled: false },
    { url: site.url, agent_probe_mode: site.agent_probe_mode },
  ]) {
    const value = mergeWebsite(site, delta)
    for (const k of ['probe_priority', 'probe_expires_at', 'fallback_check']) assert.equal(k in value, false)
  }
  assert.equal(site.probe_priority, true)
})
test('overlapping expiry and visibility events cause only one concurrent read, with one trailing refresh', async () => {
  let calls = 0,
    finish
  const first = new Promise((resolve) => {
    finish = resolve
  })
  const batch = coalesceWebsiteReads(async () => {
    if (++calls === 1) await first
  })
  batch.request()
  batch.request()
  batch.request()
  await delay(100)
  assert.equal(calls, 1)
  batch.request()
  batch.request()
  finish()
  await delay(180)
  assert.equal(calls, 2)
  batch.request()
  batch.close()
  await delay(90)
  assert.equal(calls, 2)
})
