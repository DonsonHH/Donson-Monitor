// Run only from a trusted source checkout. No network bootstrap or default admin password.
import { randomBytes, randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { hashPassword } from './native/identity/password.mjs'
import { connect, consolePort } from './config.mjs'
import { initialize } from './db.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const secret = () => randomBytes(32).toString('hex')
const write = (file, data) =>
  writeFile(file, JSON.stringify(data, null, 2) + '\n', { mode: 0o600, flag: 'wx' })

async function privatePath(directory) {
  if (!isAbsolute(directory)) throw Error('Use an absolute path')
  const path = join(await realpath(dirname(resolve(directory))), basename(resolve(directory)))
  const offset = relative(await realpath(root), path)
  if (!isAbsolute(offset) && !/^\.\.(?:[\\/]|$)/.test(offset))
    throw Error('Choose a path outside the checkout')
  return path
}

async function checkPrivate(path, folder = false) {
  const meta = await lstat(path)
  if (folder ? !meta.isDirectory() : !meta.isFile()) throw Error('Unexpected path type')
  if (process.platform !== 'win32' && (meta.uid !== process.getuid() || meta.mode & 0o077))
    throw Error('Private files must be owner-only')
}

function validate({ origin, port }) {
  if (typeof origin !== 'string' || !origin.startsWith('https://') || new URL(origin).origin !== origin)
    throw Error('Expected HTTPS origin without a path')
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Error('Invalid port')
}

export async function prepare(directory, origin) {
  const dir = await privatePath(directory)
  const setup = {
    origin,
    port: 9462,
    target: { host: '127.0.0.1', port: 5432, user: 'postgres', database: 'monitor_local', password: '' },
    jwt: secret(),
    runtimePassword: secret(),
    archiveKey: secret(),
    dedicated: true,
  }
  setup.adminPort = consolePort(setup)
  validate(setup)
  await mkdir(dir, { mode: 0o700 })
  await write(join(dir, 'setup.json'), setup)
  await write(join(dir, 'first-login.json'), {
    username: 'admin',
    password: randomBytes(24).toString('base64url'),
  })
}

export async function install(directory) {
  const dir = await privatePath(directory)
  await checkPrivate(dir, true)
  const read = async (name) => {
    const file = join(dir, name + '.json')
    await checkPrivate(file)
    return JSON.parse(await readFile(file, 'utf8'))
  }
  const setup = await read('setup')
  const { target, origin, port, jwt, runtimePassword, archiveKey, dedicated } = setup
  const adminPort = consolePort(setup)
  const { username, password } = await read('first-login')
  validate({ origin, port })
  const secrets = [jwt, runtimePassword, archiveKey]
  if (dedicated !== true || new Set(secrets).size !== 3 || !secrets.every((s) => /^[a-f0-9]{64}$/.test(s)))
    throw Error('Invalid setup keys')
  if (
    typeof username !== 'string' ||
    !username.trim() ||
    Buffer.byteLength(username) > 64 ||
    typeof password !== 'string' ||
    password.length < 16
  )
    throw Error('Invalid first login')
  const owner = { id: randomUUID(), username: username.trim(), hash: await hashPassword(password) }
  const pool = connect(target)
  const runtime = {
    origin,
    port,
    adminPort,
    jwt,
    dir: join(dir, 'runtime'),
    mode: 'live',
    schedule: false,
    target: {
      host: target.host,
      port: target.port || 5432,
      database: target.database,
      user: 'cf_monitor_worker',
      password: runtimePassword,
    },
  }
  try {
    // Probe the destination before touching PostgreSQL. A failed database transaction leaves a
    // retryable draft, and an earlier installation can never be overwritten.
    const file = join(dir, 'runtime.json')
    const existing = await lstat(file).catch((e) => {
      if (e.code !== 'ENOENT') throw e
      return null
    })
    if (!existing) await write(file, runtime)
    else if (JSON.stringify(await read('runtime')) !== JSON.stringify(runtime))
      throw Error('Configuration changed')
    await initialize(pool, runtimePassword, owner)
  } finally {
    await pool.end()
  }
}

if (import.meta.main) {
  try {
    const [action, directory, origin] = process.argv.slice(2)
    if (action === 'prepare') await prepare(directory, origin)
    else if (action === 'install') await install(directory)
    else throw Error('Invalid action')
    console.log(
      action === 'prepare' ? 'Private setup files created.' : 'Database initialized. Scheduling is off.',
    )
  } catch (error) {
    console.error(
      'Setup stopped. Check the private paths, settings and empty dedicated database.',
      error.code || error.name,
    )
    process.exitCode = 1
  }
}
