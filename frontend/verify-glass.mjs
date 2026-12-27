// Check the kit against the pinned upstream Git blobs, including line endings.
import { createHash } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import { strict as assert } from 'node:assert'
const root = new URL('./src/components/liquid-glass/', import.meta.url)
const { sha256, commit } = JSON.parse(
  await readFile(new URL('./liquid-glass.lock.json', import.meta.url), 'utf8'),
)
const files = await readdir(root, { recursive: true, withFileTypes: true })
const hashes = {}
for (const f of files) {
  if (f.isDirectory()) continue
  assert.ok(f.isFile())
  const { join, relative } = await import('node:path')
  const { fileURLToPath } = await import('node:url')
  const path = join(f.parentPath, f.name)
  hashes[relative(fileURLToPath(root), path).replaceAll('\\', '/')] = createHash('sha256')
    .update(await readFile(path))
    .digest('hex')
}
assert.deepEqual(hashes, sha256)
console.log('Liquid Glass', commit.slice(0, 8), Object.keys(hashes).length, 'files verified')
