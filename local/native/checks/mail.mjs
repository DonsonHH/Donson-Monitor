import { connect as tcp, isIP } from 'node:net'
import { connect as tls } from 'node:tls'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { hostname, pin } from './outbound.mjs'

// SMTP speaks first. Do not pipeline commands or send a credential until the
// certificate for the original DNS name has been verified after the upgrade.
async function openMail({ host, port, secure, destination, signal }) {
  const options = { host: destination.address, port, family: destination.family, signal }
  const encrypted = { servername: host, minVersion: 'TLSv1.2', rejectUnauthorized: true, signal }
  let socket = secure ? tls({ ...options, ...encrypted }) : tcp(options)
  const close = () => socket.destroy()
  const wait = async (event) => {
    // Keep an error observer between replies. A failed stream causes the next
    // command to reject rather than an unhandled EventEmitter error.
    socket.on('error', () => {})
    socket.pause()
    try {
      await once(socket, event, { signal })
    } catch (err) {
      close()
      throw err
    }
  }
  await wait(secure ? 'secureConnect' : 'connect')
  return {
    close,
    async startTls() {
      if (socket.readableLength || socket.destroyed) throw Error('Unexpected SMTP state')
      socket = tls({ ...encrypted, socket })
      await wait('secureConnect')
    },
    exchange(line) {
      signal.throwIfAborted()
      if (socket.destroyed || !socket.writable || socket.readableEnded) throw Error('SMTP closed')
      return new Promise((resolve, reject) => {
        let text = ''
        const cleanup = () => {
          socket.pause()
          socket.off('data', receive)
          socket.off('close', fail)
          socket.off('end', fail)
          socket.off('error', fail)
          signal.removeEventListener('abort', fail)
        }
        const fail = () => {
          cleanup()
          reject(Error('SMTP exchange failed'))
        }
        function receive(data) {
          text += data.toString('latin1')
          if (text.length > 16384) return fail()
          if (!text.endsWith('\r\n')) return
          const lines = text.slice(0, -2).split('\r\n')
          const code = lines[0].slice(0, 3)
          if (
            !/^\d{3}$/.test(code) ||
            lines.some((entry, i) => entry.slice(0, 3) !== code || (i < lines.length - 1 && entry[3] !== '-'))
          )
            return fail()
          if (lines.at(-1)[3] === '-') return
          if (lines.at(-1).length > 3 && lines.at(-1)[3] !== ' ') return fail()
          cleanup()
          resolve({ code: Number(code), text })
        }
        socket.on('data', receive)
        socket.once('error', fail)
        socket.once('end', fail)
        socket.once('close', fail)
        signal.addEventListener('abort', fail, { once: true })
        if (line !== null) socket.write(line + '\r\n')
        socket.resume()
      })
    },
  }
}
const encode = (value) => Buffer.from(value).toString('base64')
function encodedHeader(value) {
  return (
    Array.from(value)
      .join('')
      .match(/.{1,12}/gu)
      ?.map((piece) => '=?UTF-8?B?' + encode(piece) + '?=')
      .join('\r\n ') || ''
  )
}
function mailData(config, event, recipients, host) {
  const from = config.email_smtp_from_address
  const label = encodedHeader(config.email_smtp_from_name || 'Donson Monitor')
  const body =
    encode(event.body.slice(0, 4096))
      .match(/.{1,76}/g)
      ?.join('\r\n') || ''
  return [
    `From: ${label} <${from}>`,
    'To: ' + recipients.join(',\r\n '),
    'Date: ' + new Date().toUTCString(),
    `Message-ID: <${randomUUID()}@${host}>`,
    'Subject: ' + encodedHeader(event.title),
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    body,
    '.',
  ].join('\r\n')
}
export async function sendMail(config, event, io, signal) {
  const host = hostname(config.email_smtp_host)
  const port = Number(config.email_smtp_port || 587)
  const security = config.email_smtp_security || 'starttls'
  const auth = config.email_smtp_auth_method || 'plain'
  const recipients = [
    ...new Set(
      config.email_smtp_recipients
        .split(/[,;\n]/)
        .map((item) => item.trim())
        .filter(Boolean),
    ),
  ]
  const from = config.email_smtp_from_address
  if (
    isIP(host) ||
    !Number.isInteger(port) ||
    port < 1 ||
    port === 25 ||
    port > 65535 ||
    !['tls', 'starttls'].includes(security) ||
    !['plain', 'login'].includes(auth) ||
    !recipients.length ||
    recipients.length > 20 ||
    ![from, ...recipients].every(
      (addr) => addr.length <= 254 && /^[a-z\d.!#$%&'*+\/=?^_`{|}~-]+@[a-z\d.-]+\.[a-z\d-]+$/i.test(addr),
    ) ||
    (io.origin && host === hostname(new URL(io.origin).hostname))
  )
    return false
  const destination = await pin(host, signal, io.lookup)
  const open = io.openMail ?? openMail
  const stream = await open({ host, port, secure: security === 'tls', destination, signal })
  async function expect(line, ...codes) {
    const { code, text } = await stream.exchange(line)
    if (!codes.includes(code)) throw Error('SMTP command rejected')
    return text
  }
  try {
    await expect(null, 220)
    const hello = 'EHLO monitor.local'
    let features = await expect(hello, 250)
    if (security === 'starttls') {
      if (!/^250[- ]STARTTLS(?:\s|$)/im.test(features)) return false
      await expect('STARTTLS', 220)
      await stream.startTls()
      features = await expect(hello, 250)
    }
    const methods =
      features
        .match(/^250[- ]AUTH[ =]([^\r\n]+)/im)?.[1]
        .toLowerCase()
        .split(/\s+/) ?? []
    if (!methods.includes(auth)) return false
    const user = config.email_smtp_username,
      password = config.email_smtp_password
    if (auth === 'login') {
      await expect('AUTH LOGIN', 334)
      await expect(encode(user), 334)
      await expect(encode(password), 235)
    } else await expect('AUTH PLAIN ' + encode('\0' + user + '\0' + password), 235)
    await expect(`MAIL FROM:<${from}>`, 250)
    for (const address of recipients) await expect(`RCPT TO:<${address}>`, 250, 251)
    await expect('DATA', 354)
    await expect(mailData(config, event, recipients, host), 250)
    // The server has accepted the message. A missing QUIT reply cannot make it unsent.
    return true
  } finally {
    stream.close()
  }
}
