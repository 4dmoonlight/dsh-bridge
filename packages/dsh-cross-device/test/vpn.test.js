import assert from 'node:assert/strict'
import { createHash, randomBytes, verify, X509Certificate } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { vpnAddressFor } from '../lib/vpn.js'
import { connect, createServer } from 'node:net'
import test from 'node:test'
import { localVpnAddress, openLanOffer } from '../lib/lan-offer.js'
import { createPairedHost, dialPaired } from '../lib/paired-transport.js'
import { createRelayCertificate } from '../lib/relay-transport.js'

test('VPN negotiation accepts only the private address actually owned by this host', () => {
  for (const address of ['0.0.0.0', '::', '127.0.0.1', '203.0.113.1', '172.32.0.1', 'fe80::1']) {
    assert.throws(() => localVpnAddress(address, () => ({ en0: [{ address }] })))
  }
  for (const address of ['192.168.33.2', '172.16.0.5', 'fd00::5']) {
    assert.equal(localVpnAddress(address, () => ({ en0: [{ address, internal: false }] })), address)
    assert.throws(() => localVpnAddress(address, () => ({})))
    assert.throws(() => localVpnAddress(address, () => ({ en0: [{ address, internal: true }] })))
  }
})

async function tcp(port) {
  const raw = connect(port, '127.0.0.1')
  raw.on('error', () => {})
  await once(raw, 'connect')
  return raw
}

test('on-demand offer is bound to the lease, signed for the guest, and closed on admission or fallback', async t => {
  const [host, viewer] = await Promise.all([createRelayCertificate(), createRelayCertificate()])
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const abort = new AbortController()
  const lease = { lease_id: 'L'.repeat(32), viewer_id: 'viewer', expires_at: Date.now() + 60000,
    authority: 'c'.repeat(32) + '.dsh-relay.localhost:40000', grant_hash: 'F'.repeat(43),
    renewable: true, viewer_fingerprint: viewer.fingerprint }
  const service = createPairedHost({ certificate: host, peer: () => viewer, target: { accept() {}, renew: () => true }, signal: abort.signal,
    addressFor(address) { assert.equal(address, '10.0.0.2'); return '127.0.0.1' } })
  service.add(lease)
  const hub = createServer(raw => { void service.accept(raw, lease.lease_id) })
  hub.listen(0, '127.0.0.1')
  await once(hub, 'listening')
  t.after(() => { abort.abort(); hub.close() })
  const frpPort = await service.listen(0)
  const history = {}
  let port, previousNonce
  for (const phase of ['initial', 'renewed', 'fallback']) {
    if (phase === 'renewed') {
      assert.equal(service.renew(lease.lease_id, lease.expires_at + 60_000), true)
      t.mock.timers.setTime(lease.expires_at + 1)
    }
    const fallback = phase === 'fallback'
    const result = await dialPaired({ certificate: viewer, peer: host, lease, history, signal: abort.signal,
      relay: () => tcp(hub.address().port), stcp: () => tcp(frpPort),
      vpn: async (_, negotiate) => {
        const hello = Buffer.alloc(84)
        hello.write('DLN2')
        const nonce = randomBytes(32)
        assert.notDeepEqual(previousNonce, nonce)
        previousNonce = nonce
        nonce.copy(hello, 4)
        hello.write('10.0.0.2', 36)
        const offer = JSON.parse(await negotiate(hello))
        const cert = new X509Certificate(Buffer.from(offer.cert, 'base64url'))
        assert.equal(createHash('sha256').update(cert.raw).digest('hex'), host.fingerprint)
        const fields = Buffer.alloc(10)
        fields.writeUInt16BE(offer.port)
        fields.writeBigUInt64BE(BigInt(offer.expires), 2)
        assert.ok(verify('sha256', Buffer.concat([hello, fields]), cert.publicKey, Buffer.from(offer.signature, 'base64url')))
        assert.ok(offer.expires > Date.now() && offer.expires <= Date.now() + 8000)
        port = offer.port
        if (fallback) throw Error('vpn_unavailable')
        return tcp(port)
      } })
    assert.equal(history.lastRoute, fallback ? 'frp' : 'vpn')
    await assert.rejects(tcp(port), { code: 'ECONNREFUSED' })
    result.destroy()
  }
})

test('existing host interface restrictions carry forward without using the fixed port', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vpn-host-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const interfaces = () => ({ en0: [{ address: '10.0.0.2' }], utun2: [{ address: '10.8.0.2' }] })
  assert.equal(vpnAddressFor(dir, '10.0.0.2', interfaces), '10.0.0.2')
  await writeFile(join(dir, 'vpn-lan.json'), '{"interface":"en0","port":5000}')
  assert.equal(vpnAddressFor(dir, '10.0.0.2', interfaces), '10.0.0.2')
  assert.throws(() => vpnAddressFor(dir, '10.8.0.2', interfaces))
})

test('an unclaimed offer expires and closes unfinished connections', async t => {
  const hello = Buffer.alloc(84)
  hello.write('DLN2')
  hello.write('10.0.0.2', 36)
  const signal = new AbortController()
  t.after(() => signal.abort())
  const lease = { info: { lease_id: 'A'.repeat(32), expires_at: Date.now() + 250 } }
  const accepted = Promise.withResolvers()
  const reply = await openLanOffer({ lease, hello, signal: signal.signal,
    certificate: { signEndpoint: () => 'signed', publicCert: 'test' },
    addressFor: () => '127.0.0.1', accept: raw => accepted.resolve(raw) })
  const { port } = JSON.parse(reply.subarray(2))
  const candidate = await tcp(port)
  await accepted.promise
  const closed = once(candidate, 'close')
  await delay(300)
  await closed
  assert.equal(lease.offer, null)
  await assert.rejects(tcp(port), { code: 'ECONNREFUSED' })
})
