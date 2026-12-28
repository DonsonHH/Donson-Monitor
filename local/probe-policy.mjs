// Local policy is pinned to the approved site IDs AND targets. Only the operator can change the policy file.
import { readFile, lstat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'

export async function readWebsitePolicy(file) {
  if (!file) return []
  if (!isAbsolute(file)) throw Error('Policy must be an absolute credential path')
  const info = await lstat(file)
  if (!info.isFile() || (info.mode & 0o077) !== 0 || info.size > 4096) throw Error('Invalid policy file')
  const entries = JSON.parse(await readFile(file, 'utf8'))
  if (
    !Array.isArray(entries) ||
    entries.length === 0 ||
    entries.length > 40 ||
    new Set(entries.map((x) => x.id)).size !== entries.length ||
    !entries.every((x) => Number.isSafeInteger(x.id) && x.id > 0 && /^[a-f0-9]{64}$/.test(x.sha256))
  )
    throw Error('Invalid probe scope')
  return entries
}
