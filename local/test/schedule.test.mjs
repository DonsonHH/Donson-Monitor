import { test } from 'node:test'
import assert from 'node:assert/strict'
import { scanSeconds, scheduleChecks } from '../native/checks/schedule.mjs'
import { maintenance } from '../native/checks/maintenance.mjs'
import { policyRefresh } from '../native/policies.mjs'

test('light scans do not accelerate alert counts, overlap or miss a crossed maintenance deadline', async () => {
  let now = 0
  const full = []
  const scans = []
  const run = scheduleChecks(
    {
      tick({ checksOnly }) {
        scans.push(now)
        if (!checksOnly) full.push(now)
      },
    },
    () => now,
  )
  for (now = scanSeconds * 1000; now <= 240000; now += scanSeconds * 1000) await run()
  assert.equal(scans.length, 16)
  assert.deepEqual(full, [120000, 240000])
  now = 345000
  const slow = run()
  now = 360000
  assert.equal(run(), slow)
  await slow
  now = 375000
  await run()
  assert.deepEqual(full, [120000, 240000, 375000])
})

test('a busy maintenance lock retries at the next scan without repeating a started alert run', async (t) => {
  let now = 0
  const full = []
  t.mock.method(console, 'error', () => {})
  const run = scheduleChecks(
    {
      async tick({ checksOnly }) {
        if (checksOnly) return true
        full.push(now)
        if (full.length === 1) return false
        if (full.length === 2) throw new Error('incomplete after alerts')
        return true
      },
    },
    () => now,
  )
  for (now = 120000; now <= 270000; now += scanSeconds * 1000) await run()
  assert.deepEqual(full, [120000, 135000, 255000])
  assert.equal(console.error.mock.calls.length, 1)
})

test('connection and lease errors retry on the next scan before counting any alert', async (t) => {
  t.mock.method(console, 'error', () => {})
  let now = 0,
    attempts = 0
  const releases = [],
    alerts = []
  const pool = {
    async connect() {
      attempts++
      if (attempts === 1) throw Error('not connected')
      return {
        async query(sql) {
          if (sql.includes('pg_try_advisory_lock')) {
            if (attempts === 2) throw Error('lease outcome unknown')
            return { rows: [{ locked: true }] }
          }
          return { rows: [], rowCount: 0 }
        },
        release(discard) {
          releases.push(discard)
        },
      }
    },
  }
  const jobs = maintenance(
    { pool, schedule: true },
    {},
    new AbortController().signal,
    { due: async () => 0 },
    { run: async () => alerts.push(now) },
  )
  const run = scheduleChecks(jobs, () => now)
  for (now = 120000; now <= 165000; now += scanSeconds * 1000) await run()
  assert.deepEqual(alerts, [150000])
  assert.deepEqual(releases, [true, false, false])
  assert.equal(console.error.mock.calls.length, 2)
  assert.equal(jobs.status().last_error, null)
})

test('failed settings reads retry next scan before consuming an alert deadline', async (t) => {
  t.mock.method(console, 'error', () => {})
  let now = 0,
    first = true
  const alerts = []
  const db = {
    async query(sql) {
      if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }] }
      if (first && sql.includes('from settings')) {
        first = false
        throw Error('settings unavailable')
      }
      return { rows: [], rowCount: 0 }
    },
    release() {},
  }
  const jobs = maintenance(
    { pool: { connect: async () => db }, schedule: true },
    {},
    new AbortController().signal,
    { due: async () => 0 },
    { run: async () => alerts.push(now) },
  )
  const run = scheduleChecks(jobs, () => now)
  now = 120000
  await run()
  assert.equal(jobs.status().last_error, 'database')
  for (now = 135000; now <= 270000; now += scanSeconds * 1000) await run()
  assert.deepEqual(alerts, [135000, 255000])
  assert.equal(jobs.status().last_error, null)
})

test('a commit arriving as the previous refresh settles still reaches live viewers', async () => {
  const first = Promise.withResolvers()
  const seen = []
  let revision = 1
  const policies = policyRefresh({
    fleet: {
      invalidate() {
        seen.push(revision)
        return first.promise
      },
    },
  })
  const earlier = policies.refresh()
  first.resolve()
  // Finish the first read before the promise's cleanup callback runs.
  await first.promise
  revision++
  await Promise.all([earlier, policies.refresh()])
  await policies.close()
  assert.deepEqual(seen, [1, 2])
})

test('a failed projection backs off, coalesces retries and stops on shutdown', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let count = 0
  const policies = policyRefresh({
    fleet: {
      invalidate() {
        count++
        throw Error('no database')
      },
    },
  })
  await policies.refresh()
  await policies.refresh()
  t.mock.timers.tick(1999)
  assert.equal(count, 2)
  t.mock.timers.tick(1)
  assert.equal(count, 3)
  await policies.close()
  t.mock.timers.tick(60000)
  assert.equal(count, 3)
})
