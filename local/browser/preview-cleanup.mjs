// Exercise the real preview's shutdown path in its own disposable directory.
// Only stop the temporary cluster started by this child, never a configured DB.
import { spawn, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { access, readFile, realpath } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import { setTimeout as wait } from 'node:timers/promises'
import { freePort } from '../scratch.mjs'

const root = fileURLToPath(new URL('../../.monitor-preview', import.meta.url))
const state = join(root, 'preview-state.json')
const exists = (file) =>
  access(file).then(
    () => true,
    (e) => {
      if (e.code !== 'ENOENT') throw e
      return false
    },
  )
assert(!(await exists(state)), 'Stop other previews first')
const port = await freePort()
const child = spawn(process.execPath, [fileURLToPath(new URL('../preview.mjs', import.meta.url))], {
  windowsHide: true,
  env: { ...process.env, PREVIEW_PORT: String(port) },
  stdio: ['ignore', 'ignore', 'pipe'],
})
const ended = once(child, 'exit')
let logs = ''
child.stderr.on('data', (data) => (logs += data))
try {
  for (let i = 0; i < 400 && child.exitCode === null && !(await exists(state)); i++) await wait(100)
  const info = JSON.parse(await readFile(state, 'utf8'))
  assert.equal(info.node, child.pid)
  assert.equal(info.origin, `http://127.0.0.1:${port}`)
  const folder = await realpath(dirname(info.dir))
  assert.equal(dirname(folder), await realpath(root))
  assert.match(basename(folder), /^signal-sandbox-[a-z0-9]+$/i)
  const data = join(folder, 'pg')
  assert.equal(await realpath(data), data)
  const [pid, path, , servicePort] = (await readFile(join(data, 'postmaster.pid'), 'utf8')).split(/\r?\n/)
  assert.equal(await realpath(path), data)
  assert.equal(Number(servicePort), info.pgPort)
  assert(Number.isSafeInteger(Number(pid)) && Number(pid) > 1)
  if (process.platform === 'win32') {
    const bin = new URL(
      '../node_modules/@embedded-postgres/windows-x64/native/bin/pg_ctl.exe',
      import.meta.url,
    )
    // The preview owns the data directory. Waiting via pg_ctl would race
    // its removal of postmaster.pid. Observe the child and its files below.
    execFileSync(fileURLToPath(bin), ['-D', data, '-W', 'stop', '-m', 'fast'], {
      windowsHide: true,
      stdio: 'ignore',
    })
  } else process.kill(Number(pid), 'SIGINT')
  const [code] = await Promise.race([
    ended,
    wait(25000, null, { ref: false }).then(() => {
      throw Error('Preview did not exit after losing its temporary database')
    }),
  ])
  assert.equal(code, 1)
  assert.equal(await exists(state), false, 'Preview left its temporary sign-in file')
  assert.equal(await exists(folder), false, 'Preview left its stopped database')
  await assert.rejects(fetch(info.origin, { signal: AbortSignal.timeout(2000) }))
  assert(!logs.includes(info.password) && !logs.includes('Unhandled') && !logs.includes('BoundPool'))
  console.log('OK preview database loss closes the listener and removes only its own credentials and files')
} finally {
  if (child.exitCode === null) child.kill('SIGTERM')
}
