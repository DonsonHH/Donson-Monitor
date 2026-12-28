// Synthetic, local-only cluster. Never accepts an existing database or credentials.
import EmbeddedPostgres from 'embedded-postgres'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm, readFile, lstat } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { setTimeout as wait } from 'node:timers/promises'
export async function freePort() {
  const s = createServer()
  await new Promise((ok, no) => s.once('error', no).listen(0, '127.0.0.1', ok))
  const port = s.address().port
  await new Promise((ok) => s.close(ok))
  return port
}
export async function scratch(parent = tmpdir()) {
  const dir = await mkdtemp(join(parent, 'signal-sandbox-'))
  const config = {
    host: '127.0.0.1',
    port: await freePort(),
    user: 'postgres',
    password: randomBytes(32).toString('hex'),
  }
  const pgd = new EmbeddedPostgres({
    ...config,
    databaseDir: join(dir, 'pg'),
    authMethod: 'scram-sha-256',
    initdbFlags: ['--encoding=UTF8', '--locale=C'],
    postgresFlags: ['-h', '127.0.0.1', '-c', 'shared_buffers=16MB', '-c', 'max_connections=24'],
    onLog: process.env.PG_DEBUG ? console.log : () => {},
    onError: process.env.PG_DEBUG ? console.error : () => {},
    persistent: true,
  })
  await pgd.initialise()
  const win = process.platform === 'win32'
  const ctl = (...args) =>
    execFileSync(
      fileURLToPath(
        new URL('./node_modules/@embedded-postgres/windows-x64/native/bin/pg_ctl.exe', import.meta.url),
      ),
      // Windows may spend tens of seconds flushing thousands of files for a
      // multi-database test cluster. Keep startup failures prompt, but allow
      // a full checkpoint on exit and still require the PID file to vanish.
      ['-D', join(dir, 'pg'), '-w', '-t', args[0] === 'stop' ? '60' : '15', ...args],
      { windowsHide: true, stdio: 'ignore' },
    )
  if (win) {
    // The OS can deny a just-probed port to pg_ctl. Retry only after a confirmed clean socket failure.
    for (let attempt = 0; attempt < 4; attempt++) {
      const log = join(dir, attempt ? 'sandbox-' + attempt + '.log' : 'sandbox.log')
      try {
        ctl(
          'start',
          '-l',
          log,
          '-o',
          '-p ' + config.port + ' -h 127.0.0.1 -c shared_buffers=16MB -c max_connections=24',
        )
        break
      } catch (error) {
        const reason = await readFile(log, 'utf8').catch(() => '')
        const active = await lstat(join(dir, 'pg', 'postmaster.pid')).then(
          () => true,
          (e) => e.code !== 'ENOENT',
        )
        if (
          active ||
          attempt === 3 ||
          !reason.includes('could not create any TCP/IP sockets') ||
          !reason.includes('database system is shut down')
        )
          throw error
        config.port = await freePort()
      }
    }
  } else await pgd.start()
  const pools = []
  return {
    dir,
    port: config.port,
    async create(database) {
      if (!/^monitor_[a-z_]+$/.test(database)) throw Error('Invalid sandbox name')
      const root = new pg.Client({ ...config, database: 'postgres' })
      await root.connect()
      try {
        await root.query('CREATE DATABASE ' + database)
      } finally {
        await root.end()
      }
      const pool = new pg.Pool({ ...config, database, max: 5 })
      pools.push(pool)
      return pool
    },
    async close({ stopping = false } = {}) {
      await Promise.all(pools.map((p) => p.end()))
      const hasPid = () =>
        lstat(join(dir, 'pg', 'postmaster.pid')).then(
          () => true,
          (e) => {
            if (e.code !== 'ENOENT') throw e
            return false
          },
        )
      if (stopping) {
        // On loss of the owner pool a PostgreSQL shutdown can already be in
        // progress. Let it finish before deciding whether to signal the server.
        for (let i = 0; i < 30 && (await hasPid()); i++) await wait(100)
      }
      if (await hasPid()) {
        try {
          if (win) ctl('stop', '-m', 'fast')
          else await pgd.stop()
        } catch (e) {
          // A competing shutdown may already be closing the database.
          for (let i = 0; i < 40 && (await hasPid()); i++) await wait(100)
          if (await hasPid()) throw e
        }
      }
      if (await hasPid()) throw Error('Refusing to remove an active temporary cluster')
      await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 })
    },
  }
}
