// TLS 1.3 with mutually pinned device certificates. The fixed-size lease preface
// and admission byte are inside TLS. Browser bytes start only after admission.
import { connect, createServer } from 'node:net'
import { once } from 'node:events'
import { createHash } from 'node:crypto'
import { acceptMux } from './relay-mux.js'
import { relayClientTls, relayServerTls, peerFingerprint, relayError } from './relay-transport.js'

const LEASE = /^[a-zA-Z0-9_-]{32}$/
const ACK = 1
const MAX_PENDING = 24

// Bind the Google-authorized connection to the viewer's local authority and
// browser grant. A forged Hub control frame cannot substitute another grant.
function binding(info) {
  return createHash('sha256').update(JSON.stringify([info.lease_id, info.authority, info.grant_hash, info.expires_at])).digest()
}

function readBytes(socket, size) {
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

export function createPairedHost({ certificate, peer, target, signal }) {
  const leases = new Map()
  const sockets = new Set()
  let activeStreams = 0
  let listener
  const closeLease = id => {
    const lease = leases.get(id)
    if (!lease) return
    leases.delete(id)
    clearTimeout(lease.timer)
    lease.socket?.destroy()
  }
  signal.addEventListener('abort', () => {
    listener?.close()
    for (const id of leases.keys()) closeLease(id)
    for (const socket of sockets) socket.destroy()
  }, { once: true })

  async function accept(raw, expectedLease) {
    if (signal.aborted || sockets.size >= MAX_PENDING) return raw.destroy()
    sockets.add(raw)
    raw.on('error', () => {})
    raw.once('close', () => sockets.delete(raw))
    let tls
    try {
      tls = await relayServerTls(raw, certificate, true)
      const fingerprint = peerFingerprint(tls)
      const header = await readBytes(tls, 64)
      const id = header.subarray(0, 32).toString('ascii')
      const lease = leases.get(id)
      if (signal.aborted || !lease || expectedLease && id !== expectedLease || lease.info.expires_at <= Date.now() ||
          peer(lease.info.viewer_id)?.fingerprint !== fingerprint || !header.subarray(32).equals(binding(lease.info))) {
        throw relayError('device_not_paired', 403)
      }
      // Only a newly authenticated carrier for the same pair/lease can replace a dropped path.
      lease.socket?.destroy()
      lease.socket = tls
      tls.once('close', () => { if (lease.socket === tls) lease.socket = null })
      tls.write(Buffer.from([ACK]))
      acceptMux(tls, stream => {
        if (signal.aborted || leases.get(id) !== lease || lease.socket !== tls || lease.info.expires_at <= Date.now() ||
            activeStreams >= MAX_PENDING) return stream.destroy()
        activeStreams++
        stream.once('close', () => { activeStreams-- })
        target.accept(lease.info, stream)
      })
    } catch { tls?.destroy(); raw.destroy() }
  }

  return {
    async listen(port) {
      listener = createServer(raw => { void accept(raw) })
      listener.maxConnections = MAX_PENDING
      listener.listen({ host: '127.0.0.1', port, exclusive: true })
      try { await once(listener, 'listening', { signal }) }
      catch (err) { listener.close(); throw err }
      listener.on('error', () => listener.close())
      return listener.address().port
    },
    accept,
    closeLease,
    add(info) {
      if (!LEASE.test(info.lease_id) || !peer(info.viewer_id) || signal.aborted || leases.has(info.lease_id) || leases.size >= 16) return
      const timer = setTimeout(() => closeLease(info.lease_id), Math.max(0, info.expires_at - Date.now()))
      timer.unref()
      leases.set(info.lease_id, { info, timer, socket: null })
    },
  }
}

export async function dialPaired({ peer, certificate, lease, relay, signal, onRoute }) {
  async function authenticate(raw) {
    let socket
    try {
      socket = await relayClientTls(raw, peer.fingerprint, certificate)
      signal.throwIfAborted()
      socket.write(Buffer.concat([Buffer.from(lease.lease_id, 'ascii'), binding(lease)]))
      if ((await readBytes(socket, 1))[0] !== ACK) throw relayError('pair_handshake_failed')
      return socket
    } catch (err) { socket?.destroy(); raw.destroy(); throw err }
  }
  if (peer.endpoint) {
    const address = new URL('tcp://' + peer.endpoint)
    const raw = connect({ host: address.hostname.replace(/^\[|\]$/g, ''), port: Number(address.port), signal })
    raw.on('error', () => {})
    const deadline = setTimeout(() => raw.destroy(relayError('frp_timeout')), 2500)
    try {
      await once(raw, 'connect', { signal })
      const socket = await authenticate(raw)
      onRoute?.('frp', socket)
      return socket
    } catch { raw.destroy(); signal.throwIfAborted() }
    finally { clearTimeout(deadline) }
  }
  const socket = await authenticate(await relay())
  onRoute?.('hub', socket)
  return socket
}
