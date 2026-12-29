// Assemble an auditable release from explicit resources. Never walk the checkout,
// preview data, platform dependencies, configuration or operational directories.
import { mkdir, readdir, writeFile, readFile, lstat, realpath } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve, relative, isAbsolute, sep } from 'node:path'
import { createHash } from 'node:crypto'
import { brotliDecompressSync, gunzipSync } from 'node:zlib'
const root = await realpath(fileURLToPath(new URL('../', import.meta.url)))
const [destination, flag, ...extra] = process.argv.slice(2)
if (!destination || extra.length || (flag && flag !== '--test'))
  throw Error('Usage: node local/build.mjs <new-directory> [--test]')
const out = resolve(destination)
const below = (parent, child) => {
  const diff = relative(parent, child)
  return !isAbsolute(diff) && diff !== '..' && !diff.startsWith('..' + sep)
}
const parent = await realpath(dirname(out))
for (const path of ['local', 'frontend', 'agent', '.git', '.monitor-preview'])
  if (below(join(root, path), parent)) throw Error('Choose a separate output directory')
const selected = new Set()
async function file(name) {
  const path = join(root, name)
  if (!(await lstat(path)).isFile() || (await realpath(path)) !== path)
    throw Error('Expected a regular input file: ' + name)
  selected.add(name)
}
async function directory(name, allow) {
  const path = join(root, name)
  if (!(await lstat(path)).isDirectory() || (await realpath(path)) !== path)
    throw Error('Invalid source directory')
  for (const item of await readdir(path, { withFileTypes: true })) {
    const child = name + '/' + item.name
    if (item.isDirectory() && /^[a-z][a-z0-9-]*$/.test(item.name)) await directory(child, allow)
    else if (item.isFile() && allow.test(item.name)) await file(child)
    else throw Error('Unexpected release input: ' + child)
  }
}
for (const name of [
  'archive.mjs',
  'db.mjs',
  'operations.mjs',
  'setup.mjs',
  'config.mjs',
  'server.mjs',
  'probe-policy.mjs',
  'package.json',
  'package-lock.json',
])
  await file('local/' + name)
await directory('local/native', /^[a-z][a-z0-9-]*\.mjs$/)
await directory('local/database', /^\d\d-[a-z-]+\.sql$/)
if (flag === '--test') {
  for (const name of ['scratch.mjs', 'fixtures.mjs', 'bench.mjs', 'setup.test.mjs'])
    await file('local/' + name)
  await directory('local/test', /^[a-z][a-z0-9-]*\.test\.mjs$/)
}
for (const dir of ['frontend/dist', 'frontend/console']) {
  await directory(
    dir,
    /^(?:index\.html|favicon\.svg|(?:app-icon|apple-touch-icon|favicon-16x16|favicon-32x32)\.png|ridge\.webp|[\w.-]+-[\w-]{8,}\.(?:js|css|woff2))(?:\.(?:gz|br))?$/,
  )
  if (!selected.has(dir + '/index.html')) throw Error('Run npm run build first')
}
let bytes = 0
const files = []
await mkdir(out, { mode: 0o700 })
for (const name of [...selected].sort()) {
  const buffer = await readFile(join(root, name))
  if (/\.(gz|br)$/.test(name)) {
    const raw = name.replace(/\.(gz|br)$/, '')
    if (
      !selected.has(raw) ||
      !(name.endsWith('.gz') ? gunzipSync : brotliDecompressSync)(buffer).equals(
        await readFile(join(root, raw)),
      )
    )
      throw Error('Invalid compressed asset')
  }
  await mkdir(dirname(join(out, name)), { recursive: true })
  await writeFile(join(out, name), buffer, { flag: 'wx' })
  files.push(createHash('sha256').update(buffer).digest('hex') + '  ' + name)
  bytes += buffer.length
}
await writeFile(join(out, 'SHA256SUMS'), files.join('\n') + '\n', { flag: 'wx' })
console.log(JSON.stringify({ mode: flag ? 'test' : 'release', files: files.length, bytes }))
