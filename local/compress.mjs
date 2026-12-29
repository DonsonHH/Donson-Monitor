import { readdir, readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { gzipSync, brotliCompressSync, constants } from 'node:zlib'
async function walk(dir) {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, e.name)
    if (e.isDirectory()) await walk(path)
    else if (e.isFile() && /\.(js|html|css|svg|json)$/.test(e.name)) {
      const source = await readFile(path)
      if (source.length > 550) {
        await writeFile(path + '.gz', gzipSync(source, { level: 9 }))
        await writeFile(
          path + '.br',
          brotliCompressSync(source, { params: { [constants.BROTLI_PARAM_QUALITY]: 9 } }),
        )
      }
    }
  }
}
await walk(fileURLToPath(new URL('../frontend/dist/', import.meta.url)))
await walk(fileURLToPath(new URL('../frontend/console/', import.meta.url)))
