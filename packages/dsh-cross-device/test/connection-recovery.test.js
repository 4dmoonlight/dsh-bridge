import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { selectCarrier } from '../lib/paired-transport.js'
import { signEndpoint, verifiedEndpoint, mergeEndpoint } from '../lib/device-pair.js'
import { createRelayCertificate } from '../lib/relay-transport.js'
import { connectionLog, connectionId } from '../lib/connection-log.js'
import { stateReader } from '../lib/state-reader.js'

test('prefer FRP but admit only one path when a slow FRP and a ready Hub overlap', async () => {
  const admitted = [], paths = []
  const outcome = await selectCarrier({
    signal: new AbortController().signal, prefer: 'frp', standby: 'hub', headStart: 5,
    async prepare(route, signal) {
      paths.push([route, signal])
      if (route === 'frp') await delay(500, undefined, { signal })
      return { route }
    },
    async admit(sock) { admitted.push(sock.route) },
    onFailure() { assert.fail('cancelled standby must not be counted as a failure') },
  })
  assert.equal(outcome.route, 'hub')
  assert.deepEqual(admitted, ['hub'])
  assert.deepEqual(paths.map(([r, s]) => [r, s.aborted]), [['frp', true], ['hub', false]])
})

test('an immediate failure wakes the standby and fast FRP avoids opening it', async () => {
  for (const fail of [false, true]) {
    const prepared = []
    const outcome = await selectCarrier({ signal: new AbortController().signal, prefer: 'frp', standby: 'hub', headStart: 60000,
      async prepare(route) { prepared.push(route); if (fail && route === 'frp') throw Error('refused'); return {} },
      async admit() {}, onFailure() {},
    })
    assert.equal(outcome.route, fail ? 'hub' : 'frp')
    assert.deepEqual(prepared, fail ? ['frp', 'hub'] : ['frp'])
  }
})

test('address proof binds both devices, Hub, fresh viewer challenge and lease, including address removal', async () => {
  const certificate = await createRelayCertificate()
  const host = { deviceId: 'target', hub: 'https://hub.example' }
  const viewer = { deviceId: 'viewer', hub: host.hub }
  const peer = { device_id: host.deviceId, fingerprint: certificate.fingerprint }
  const lease = { viewer_id: viewer.deviceId, lease_id: 'lease-one', grant_hash: 'fresh', expires_at: Date.now() + 10000 }
  for (const endpoint of ['', 'frp.example:6003']) {
    const proof = signEndpoint(certificate, host, lease, endpoint)
    assert.equal(verifiedEndpoint(proof, viewer, peer, lease), endpoint)
    for (const [p, v, target, l] of [
      [{ ...proof, endpoint: 'other.example:444' }, viewer, peer, lease],
      [{ ...proof, revision: 123 }, viewer, peer, lease],
      [proof, viewer, peer, { ...lease, grant_hash: 'different' }],
      [proof, viewer, peer, { ...lease, lease_id: 'lease-two' }],
      [proof, { ...viewer, hub: 'https://another.example' }, peer, lease],
      [proof, { ...viewer, deviceId: 'another' }, peer, lease],
      [proof, viewer, { ...peer, fingerprint: 'a'.repeat(64) }, lease],
    ]) assert.throws(() => verifiedEndpoint(p, v, target, l), /invalid_endpoint_proof/)
  }
})

test('local logs rotate, correlate both ends and ignore non-allowlisted detail', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-log-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const log = connectionLog(dir, 400)
  const secret = 'private-fixture-value'
  for (let i = 0; i < 10; i++) log('route.selected', { leaseId: secret, url: secret, token: secret, reason: secret, route: 'hub', elapsed: 21 })
  for (const suffix of ['', '.1']) {
    const file = join(dir, 'connections.jsonl' + suffix)
    const data = await readFile(file, 'utf8')
    assert.equal((await stat(file)).mode & 0o777, 0o600)
    assert.ok(Buffer.byteLength(data) <= 400)
    assert.ok(!data.includes(secret))
    for (const line of data.trim().split('\n')) assert.equal(JSON.parse(line).connection_id, connectionId(secret))
  }
})

test('state reader recovers from missing rows and cannot restore an old identity or a late cursor', async () => {
  const read = stateReader()
  const row = { device_id: 'b', sessions: ['latest'] }
  const snapshot = { mode: 'snapshot', cursor: 'c1', devices: [row] }
  await read('owner', async cursor => { assert.equal(cursor, 'start'); return snapshot })
  let resolveLate
  const late = read('owner', () => new Promise(resolve => { resolveLate = resolve }))
  const calls = []
  const result = await read('owner', async cursor => {
    calls.push(cursor)
    return cursor === 'start' ? { ...snapshot, cursor: 'c3' } :
      { mode: 'delta', base: cursor, cursor: 'c2', members: [{ device_id: 'unknown' }], devices: [] }
  })
  assert.deepEqual(calls, ['c1', 'start'])
  assert.deepEqual(result.devices, [row])
  resolveLate(snapshot)
  await late
  await read('owner', async cursor => { assert.equal(cursor, 'c3'); return snapshot })
  await read('another', async cursor => { assert.equal(cursor, 'start'); return { devices: [] } })
})

test('simultaneous TLS handshakes commit one path and lost admission ACK cannot commit the other', async () => {
  for (const loseAck of [false, true]) {
    const gates = [], admissions = [], paths = []
    const selecting = selectCarrier({
      signal: new AbortController().signal, prefer: 'frp', standby: 'hub', headStart: 0,
      prepare(route, signal) {
        paths.push(signal)
        return new Promise(resolve => {
          gates.push(() => resolve(route))
          if (gates.length === 2) for (const ready of gates) ready()
        })
      },
      async admit(route) { admissions.push(route); if (loseAck) throw Error('lost_ack') },
      onFailure() {},
    })
    if (loseAck) await assert.rejects(selecting, /lost_ack/)
    else await selecting
    assert.equal(admissions.length, 1)
    assert.equal(paths.filter(s => !s.aborted).length, loseAck ? 0 : 1)
  }
})

test('out-of-order successful opens cannot restore an older address or undo a withdrawal', () => {
  const initial = { endpoint: 'frp.example:6001' }
  const next = mergeEndpoint(initial, 'frp.example:6002', 10)
  const cleared = mergeEndpoint(next, '', 11)
  assert.equal(mergeEndpoint(cleared, 'frp.example:6002', 10), cleared)
  assert.equal(mergeEndpoint(cleared, '', 11), cleared)
  assert.throws(() => mergeEndpoint(cleared, 'frp.example:6002', 11), /invalid_endpoint_proof/)
})
