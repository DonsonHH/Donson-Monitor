import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFile, writeFile, lstat, realpath } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join, basename } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { createServer } from 'node:net'
const here = dirname(fileURLToPath(import.meta.url)),
  preview = join(here, '../preview.mjs')
const parent = join(here, '../../.monitor-preview'),
  state = join(parent, 'preview-state.json')
const listener = createServer()
listener.listen(0, '127.0.0.1')
await once(listener, 'listening')
const { port } = listener.address()
await new Promise((ok) => listener.close(ok))
const child = (script, env = {}) =>
  spawn(process.execPath, [script], {
    cwd: here,
    windowsHide: true,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
const present = async () =>
  lstat(state).then(
    () => true,
    (e) => {
      if (e.code !== 'ENOENT') throw e
      return false
    },
  )
assert(!(await present()), 'Stop the interactive preview first. Tests create a new disposable database.')
const app = child(preview, { PREVIEW_PORT: String(port) })
const ended = once(app, 'exit')
let owned
app.stdout.resume()
app.stderr.resume()
try {
  for (let i = 0; i < 300; i++) {
    if (app.exitCode !== null) throw Error('Could not start the preview')
    if (await present()) {
      const data = JSON.parse(await readFile(state, 'utf8'))
      assert.equal(data.node, app.pid)
      assert.equal(data.origin, `http://127.0.0.1:${port}`)
      const folder = dirname(data.dir)
      assert.equal(dirname(await realpath(folder)), await realpath(parent))
      assert.match(basename(folder), /^signal-sandbox-[a-z0-9]+$/i)
      owned = folder
      break
    }
    await wait(100)
  }
  assert(owned, 'Preview readiness timed out')
  for (const suite of [
    'entrances',
    'public',
    'readings',
    'appearance',
    'preferences',
    'manage',
    'account',
    ...(process.argv.includes('--expiry') ? ['step-up'] : []),
  ]) {
    const task = child(join(here, suite + '.mjs'))
    const done = once(task, 'exit')
    task.stdout.pipe(process.stdout, { end: false })
    let detail = ''
    task.stderr.on('data', (d) => (detail += d))
    const [code] = await done
    if (code !== 0) {
      // Playwright call logs can include filled fields and generated one-time codes.
      const frames =
        detail
          .match(/[a-z-]+\.mjs:\d+:\d+/g)
          ?.slice(-4)
          .join(' ') || ''
      throw Error(`${suite} browser test failed at ${frames}`)
    }
  }
} finally {
  if (owned) await writeFile(join(owned, 'stop'), 'stop', { flag: 'wx' })
  else app.kill()
  const [code] = await ended
  if (owned) assert(code === 0 && !(await present()), 'Preview shutdown failed')
}
