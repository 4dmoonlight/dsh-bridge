import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connect } from 'node:net'
import { once } from 'node:events'
import { loadDeviceCertificate, pairingCard, readPairingCard, frpEndpoint } from '../lib/device-pair.js'
import { createPairedHost, dialPaired } from '../lib/paired-transport.js'
import { createRelayCertificate } from '../lib/relay-transport.js'

const hub = 'https://hub.example.test'
test('two concurrent first starts share one private device identity; cards are scoped to Hub and Google device', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'bridge-devices-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const [first, second] = await Promise.all([1, 2].map(() => loadDeviceCertificate(directory, hub, 'target')))
  assert.equal(first.fingerprint, second.fingerprint)
  const [file] = await readdir(directory)
  assert.equal((await stat(join(directory, file))).mode & 0o777, 0o600)
  const identity = { hub_url: hub, device_id: 'target', frp_endpoint: 'frp.example.test:6002' }
  const card = pairingCard(identity, first)
  assert.deepEqual(readPairingCard(card, hub, 'target'), { device_id: 'target', fingerprint: first.fingerprint, endpoint: identity.frp_endpoint })
  assert.throws(() => readPairingCard(card, hub, 'other'))
  assert.throws(() => readPairingCard(card, 'https://other.example.test', 'target'))
  for (const bad of ['frp.example.test', 'https://frp.example.test:7000', 'host:65536', 'me@host:1', 'host:0', 'host:1/path']) {
    assert.throws(() => frpEndpoint(bad))
  }
  assert.equal(frpEndpoint('[::1]:6001'), '[::1]:6001')
})

test('both paths enforce endpoint pins, active Google lease, grant binding and revocation', { timeout: 20000 }, async t => {
  const [host, viewer, stranger] = await Promise.all([1, 2, 3].map(() => createRelayCertificate()))
  const abort = new AbortController()
  t.after(() => abort.abort())
  let streams = 0
  const hostSide = createPairedHost({
    certificate: host, peer: id => id === 'viewer' ? viewer : null, signal: abort.signal,
    target: { accept() { streams++ } },
  })
  const port = await hostSide.listen(0)
  const lease = { lease_id: 'x'.repeat(32), viewer_id: 'viewer', expires_at: Date.now() + 60_000,
    authority: 'a'.repeat(32) + '.dsh-relay.localhost:40000', grant_hash: 'A'.repeat(43) }
  hostSide.add(lease)
  const rawRelay = async () => {
    const raw = connect(port, '127.0.0.1')
    await once(raw, 'connect')
    return raw
  }
  async function dial(certificate, pin, info, endpoint = '') {
    return dialPaired({ certificate, peer: { fingerprint: pin.fingerprint, endpoint }, lease: info,
      relay: rawRelay, signal: abort.signal })
  }
  for (const endpoint of ['', '127.0.0.1:' + port]) {
    await assert.rejects(dial(stranger, host, lease, endpoint), 'unpaired client certificate')
    await assert.rejects(dial(viewer, stranger, lease, endpoint), 'substituted host certificate')
    await assert.rejects(dial(viewer, host, { ...lease, grant_hash: 'B'.repeat(43) }, endpoint), 'tampered grant')
  }
  const valid = await dial(viewer, host, lease, '127.0.0.1:' + port)
  const closed = once(valid, 'close')
  valid.resume()
  hostSide.closeLease(lease.lease_id)
  await closed
  await assert.rejects(dial(viewer, host, lease), 'closed lease cannot reconnect')
  assert.equal(streams, 0)
})

test('VPN is prepared before relay, pins both peers and falls back on an unavailable path', async t => {
  const [host, viewer] = await Promise.all([createRelayCertificate(), createRelayCertificate()])
  const abort = new AbortController()
  t.after(() => abort.abort())
  const service = createPairedHost({ certificate: host, peer: () => viewer, target: { accept() {} }, signal: abort.signal })
  const port = await service.listen(0)
  const lease = { lease_id: 'q'.repeat(32), viewer_id: 'viewer', expires_at: Date.now() + 60000,
    authority: 'c'.repeat(32) + '.dsh-relay.localhost:40000', grant_hash: 'F'.repeat(43) }
  service.add(lease)
  const connectHost = async () => {
    const raw = connect(port, '127.0.0.1')
    await once(raw, 'connect')
    return raw
  }
  let relayUses = 0
  const history = {}
  const common = { certificate: viewer, peer: host, lease, history, signal: abort.signal,
    relay: async () => { relayUses++; return connectHost() } }
  const direct = await dialPaired({ ...common, vpn: connectHost })
  assert.equal(history.lastRoute, 'vpn')
  assert.equal(relayUses, 0)
  direct.destroy()
  const fallback = await dialPaired({ ...common, vpn: async () => { throw Error('vpn_unavailable') } })
  assert.equal(history.lastRoute, 'hub')
  assert.equal(history.reason, 'vpn_unavailable')
  assert.equal(relayUses, 1)
  fallback.destroy()
})
