import { readdir, stat } from 'node:fs/promises'
import { createReadStream } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join, extname } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { accepts, problem } from './http.mjs'

const mime = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.avif': 'image/avif',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
}

// Build the allow-list at startup. No request path ever becomes a filesystem path.
export async function assets(root, consoleAccess = false) {
  root ??= fileURLToPath(
    new URL(consoleAccess ? '../../frontend/console/' : '../../frontend/dist/', import.meta.url),
  )
  const files = new Map()
  async function walk(dir, prefix) {
    const entries = await readdir(dir, { withFileTypes: true })
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      const path = join(dir, entry.name)
      const url = prefix + entry.name
      if (entry.isDirectory()) await walk(path, url + '/')
      else if (entry.isFile() && mime[extname(url.replace(/\.(br|gz)$/, ''))]) {
        const meta = await stat(path)
        files.set(url, { path, length: meta.size })
      }
    }
  }
  await walk(root, '/').catch((error) => {
    if (error.code !== 'ENOENT') throw error
  })
  return async (req, res, pathname) => {
    if (!consoleAccess && /^\/(?:admin|login)(?:\/|$)/i.test(pathname)) throw problem(404, 'not_found')
    const route =
      pathname === '/' ||
      /^\/(?:admin|login|instance|telemetry|nodes|websites|sites)(?:\/[\w-]+)*\/?$/.test(pathname)
    const missingPage =
      !route &&
      /^\/[a-z][\w/-]*$/i.test(pathname) &&
      !/^\/(?:api|assets|local|agent|worker|supabase)(?:\/|$)/i.test(pathname) &&
      /\btext\/html\b/.test(req.headers.accept || '')
    if (missingPage) res.statusCode = 404
    const url = route || missingPage ? '/index.html' : pathname
    const type = mime[extname(url)]
    if (!type || !files.has(url)) throw problem(404, 'not_found', '页面不存在')
    const format = [
      ['br', '.br'],
      ['gzip', '.gz'],
    ].find(([encoding, suffix]) => accepts(req, encoding) && files.has(url + suffix))
    const file = files.get(url + (format?.[1] || ''))
    res.setHeader('Content-Type', type)
    res.setHeader('Content-Length', file.length)
    res.setHeader('Vary', 'Accept-Encoding')
    if (format) res.setHeader('Content-Encoding', format[0])
    if (!consoleAccess && /^\/assets\/[\w.-]+-[\w-]{8,}\.(js|css|woff2|svg|png|webp|avif)$/.test(url))
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable')
    if (req.method === 'HEAD') return res.end()
    await pipeline(createReadStream(file.path), res)
  }
}
