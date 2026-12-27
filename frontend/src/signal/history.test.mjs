import { test } from 'node:test'
import assert from 'node:assert/strict'
import { historyWindow, historySegments } from './history.ts'
test('24-hour view goes past 500 rows and preserves missing time', async (t) => {
  const base = Date.now()
  const rows = Array.from({ length: 720 }, (_, i) => ({
    time: new Date(base - 120000 * i).toISOString(),
    cpu: 18,
  }))
  let count = 0
  t.mock.method(globalThis, 'fetch', async (url) => {
    const params = new URL(url, 'http://localhost').searchParams
    assert.equal(params.get('limit'), '500')
    if (count++ === 0)
      return Response.json({ data: rows.slice(0, 500), has_more: true, next_cursor: rows[499].time })
    assert.equal(params.get('cursor'), rows[499].time)
    return Response.json({ data: rows.slice(500), has_more: false })
  })
  const result = await historyWindow('demo', 24, false, new AbortController().signal)
  assert.equal(result.items.length, 720)
  assert.equal(result.truncated, false)
  const narrow = [...result.items.slice(0, 5), ...result.items.slice(-5)]
  const segments = historySegments(narrow, [0, 1, null, 3, 4, 5, 6, 7, 8, 9], result.start, result.end)
  assert.deepEqual(
    segments.map((a) => a.length),
    [2, 2, 5],
  )
  assert.ok(segments[2][0][0] > 980)
})
