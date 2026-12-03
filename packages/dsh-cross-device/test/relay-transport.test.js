import assert from 'node:assert/strict'
import { once } from 'node:events'
import { Duplex, PassThrough } from 'node:stream'
import { buffer as readBytes } from 'node:stream/consumers'
import { acceptMux, createMuxClient } from '../lib/relay-mux.js'
import { test } from 'node:test'
import { createRelayCertificate, relayClientTls, relayServerTls } from '../lib/relay-transport.js'

function link() {
  const left = new PassThrough()
  const right = new PassThrough()
  const chunks = []
  left.on('data', chunk => chunks.push(Buffer.from(chunk)))
  right.on('data', chunk => chunks.push(Buffer.from(chunk)))
  return { viewer: Duplex.from({ readable: left, writable: right }), host: Duplex.from({ readable: right, writable: left }), chunks }
}

test('device-to-device TLS authenticates a target cert and keeps plaintext out of the carrier', async () => {
  const certificate = await createRelayCertificate()
  const { viewer, host, chunks } = link()
  const [client, server] = await Promise.all([relayClientTls(viewer, certificate.fingerprint), relayServerTls(host, certificate)])
  try {
    assert.equal(client.getProtocol(), 'TLSv1.3')
    const received = once(server, 'data')
    const sensitive = 'fixture application payload should not reach relay in plaintext'
    client.write(sensitive)
    assert.equal((await received)[0].toString(), sensitive)
    assert.equal(Buffer.concat(chunks).includes(sensitive), false)
  } finally {
    client.destroy()
    server.destroy()
  }
})

test('a different target TLS certificate fails closed before application traffic', async () => {
  const certificate = await createRelayCertificate()
  const { viewer, host } = link()
  const result = relayServerTls(host, certificate).then(socket => { socket.destroy() }, () => {})
  await assert.rejects(relayClientTls(viewer, '0'.repeat(64)), { message: 'relay_bad_certificate' })
  await result
})

// A cancelled request must reset its stream on both ends. Destroying only the
// local stream left the peer's request open on Node 22, where a plain
// destroy() never sends RST_STREAM.
test('cancelling a multiplexed request closes the peer-side stream', { timeout: 5000 }, async t => {
  const { viewer, host } = link()
  const certificate = await createRelayCertificate()
  const client = createMuxClient(async () => relayClientTls(viewer, certificate.fingerprint))
  t.after(() => client.close())
  const controller = new AbortController()
  const opening = client.open(controller.signal)
  const server = await relayServerTls(host, certificate)
  let admitted
  acceptMux(server, stream => {
    admitted = stream
    // Answer with more than the window and never drain it here: the client
    // cancels while the peer still has data queued for this request.
    stream.end(Buffer.alloc(1024 * 1024, 0xfb))
  })
  const stream = await opening
  await once(stream, 'response')
  // The peer must learn the request was cancelled. Destroying only the local
  // stream left this promise pending forever on 22.x, leaking the request.
  const closed = once(admitted, 'close')
  controller.abort()
  await closed
  assert.equal(admitted.destroyed, true)
})

test('multiplexed requests share one pinned connection and isolate backpressure and cancellation', { timeout: 5000 }, async t => {
  const { viewer, host } = link()
  const certificate = await createRelayCertificate()
  let dials = 0
  const client = createMuxClient(async () => { dials++; return relayClientTls(viewer, certificate.fingerprint) })
  t.after(() => client.close())
  const first = new AbortController()
  const healthy = new AbortController()
  const opens = Promise.all([client.open(first.signal), client.open(healthy.signal)])
  const server = await relayServerTls(host, certificate)
  let count = 0
  const body = Buffer.alloc(1024 * 1024, 0xfb)
  let blocked
  acceptMux(server, stream => {
    if (++count === 1) {
      blocked = stream
      stream.end(body)
    } else stream.pipe(stream)
  })
  const [paused, other] = await opens
  const echoed = readBytes(other)
  other.end(body)
  assert.deepEqual(await echoed, body)
  assert.equal(paused.readableEnded, false)
  assert.ok(paused.readableLength < body.length)
  const reset = once(blocked, 'close')
  first.abort()
  await reset
  const last = await client.open(healthy.signal)
  const read = readBytes(last)
  last.end('still usable')
  assert.equal((await read).toString(), 'still usable')
  assert.equal(dials, 1)
  client.close()
  await assert.rejects(client.open(healthy.signal))
})
