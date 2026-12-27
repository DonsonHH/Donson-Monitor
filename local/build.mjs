import { build } from 'esbuild'
import { mkdir, copyFile, readdir, writeFile, readFile, cp } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { resolve, join } from 'node:path'
import { createHash } from 'node:crypto'
import './compress.mjs'
const here = fileURLToPath(new URL('.', import.meta.url))
const out = resolve(process.argv[2])
await mkdir(out, { recursive: false, mode: 0o700 })
const built = join(out, 'local/built')
await mkdir(built, { recursive: true })
const opts = { format: 'esm', target: 'es2022', bundle: true, external: ['node:*', 'cloudflare:*'] }
await build({
  ...opts,
  entryPoints: [join(here, 'entry.mjs')],
  platform: 'browser',
  outfile: join(built, 'worker.mjs'),
})
await build({
  ...opts,
  entryPoints: [resolve(here, '../worker/src/auth/mfa.ts')],
  platform: 'node',
  outfile: join(built, 'mfa.mjs'),
})
for (const f of [
  'package.json',
  'package-lock.json',
  'runtime.mjs',
  'db.mjs',
  'probe-policy.mjs',
  'archive.mjs',
  'operations.mjs',
  'server.mjs',
  'config.mjs',
  '002_local.sql',
  'upgrade.mjs',
]) {
  await copyFile(join(here, f), join(out, 'local', f))
}
if (process.argv.includes('--test')) {
  for (const f of ['scratch.mjs', 'fixtures.mjs', 'bench.mjs', 'test'])
    await cp(join(here, f), join(out, 'local', f), { recursive: true })
}
await cp(resolve(here, '../supabase/migrations'), join(out, 'supabase/migrations'), { recursive: true })
await cp(resolve(here, '../frontend/dist'), join(out, 'frontend/dist'), { recursive: true })
const files = []
async function scan(relative = '') {
  for (const name of (await readdir(join(out, relative))).sort()) {
    const path = relative + name
    if ((await import('node:fs')).statSync(join(out, path)).isDirectory()) await scan(path + '/')
    else
      files.push(
        createHash('sha256')
          .update(await readFile(join(out, path)))
          .digest('hex') +
          '  ' +
          path,
      )
  }
}
await scan()
await writeFile(join(out, 'SHA256SUMS'), files.join('\n') + '\n')
console.log('Verified package inputs:', files.length)
