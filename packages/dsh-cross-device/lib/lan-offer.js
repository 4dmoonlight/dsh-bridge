// The encrypted negotiation channel carries only a one-use guest challenge and a signed offer.
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createServer, isIP } from 'node:net'
import { networkInterfaces } from 'node:os'
import { relayError } from './relay-transport.js'

export const HELLO_SIZE = 84
const OFFER_MS = 8000

export function offerBinding(leaseBinding) {
  return createHash('sha256').update('dsh-vpn-offer/2').update(leaseBinding).digest()
}

export function localVpnAddress(address, interfaces = networkInterfaces) {
  const family = isIP(address)
  if (!(family === 4 && /^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.)/.test(address) ||
        family === 6 && /^f[cd]/i.test(address))) throw relayError('vpn_address_unavailable')
  const normalize = v => family === 6 ? new URL('http://[' + v + ']').hostname : v
  const owned = Object.values(interfaces()).flat().some(entry => entry && !entry.internal &&
    isIP(entry.address) === family && normalize(entry.address) === normalize(address))
  if (!owned) throw relayError('vpn_address_unavailable')
  return address
}

export function readBytes(socket, size) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(fail, 4000)
    timer.unref()
    function done() {
      clearTimeout(timer)
      socket.off('readable', read)
      socket.off('close', fail)
      socket.off('end', fail)
      socket.off('error', fail)
    }
    function fail() { done(); reject(relayError('pair_handshake_failed')) }
    function read() {
      const bytes = socket.read(size)
      if (bytes) { done(); resolve(bytes) }
      else if (socket.destroyed || socket.readableEnded) fail()
    }
    socket.on('readable', read).once('close', fail).once('end', fail).once('error', fail)
    read()
  })
}

export async function readOffer(socket) {
  const size = (await readBytes(socket, 2)).readUInt16BE()
  if (!size || size > 4096) throw relayError('invalid_vpn_offer')
  return readBytes(socket, size)
}

export function offerFrame(body) {
  const length = Buffer.alloc(2)
  length.writeUInt16BE(body.length)
  return Buffer.concat([length, body])
}

// A listener belongs to one live, authenticated lease. Closing admission keeps
// its already authenticated data socket and destroys all unfinished handshakes.
export async function openLanOffer({ lease, hello, certificate, addressFor, accept, signal }) {
  if (hello.length !== HELLO_SIZE || hello.toString('ascii', 0, 4) !== 'DLN2') throw relayError('invalid_vpn_offer')
  const address = addressFor(hello.subarray(36).toString('utf8').replace(/\0+$/, ''))
  const expires = Math.min(Date.now() + OFFER_MS, lease.info.expires_at)
  const stop = new AbortController()
  const lifetime = AbortSignal.any([signal, stop.signal])
  const clients = new Set()
  const server = createServer(raw => {
    if (lifetime.aborted || lease.offer !== offer) return raw.destroy()
    clients.add(raw)
    raw.once('close', () => clients.delete(raw))
    void accept(raw, lease.info.lease_id, 'vpn', offer)
  })
  const offer = {
    close(keep) {
      clearTimeout(timer)
      if (lease.offer === offer) lease.offer = null
      stop.abort()
      for (const raw of clients) if (raw !== keep) raw.destroy()
    },
  }
  const timer = setTimeout(() => offer.close(), Math.max(0, expires - Date.now()))
  timer.unref()
  lease.offer?.close()
  lease.offer = offer
  server.maxConnections = 4
  server.on('error', () => offer.close())
  try {
    signal.throwIfAborted()
    server.listen({ host: address, port: 0, exclusive: true, signal: lifetime })
    await once(server, 'listening', { signal: lifetime })
    if (lease.offer !== offer || expires <= Date.now()) throw relayError('vpn_offer_expired')
    const port = server.address().port
    const fields = Buffer.alloc(10)
    fields.writeUInt16BE(port)
    fields.writeBigUInt64BE(BigInt(expires), 2)
    const signature = certificate.signEndpoint(Buffer.concat([hello, fields]))
    return offerFrame(Buffer.from(JSON.stringify({ port, expires, cert: certificate.publicCert, signature })))
  } catch (err) { offer.close(); throw err }
}
