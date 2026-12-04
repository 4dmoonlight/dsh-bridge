import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { connectRelayStream, relayClientTls } from '../lib/relay-transport.js'
import { pairingCard } from '../lib/device-pair.js'
import { registerWebAccess } from '../lib/web-access.js'

const hub = 'https://hub.fixture.test'
const local = 'http://127.0.0.1:3080'
const token = 'web_' + 'x'.repeat(48)
const authority = 'f'.repeat(32) + '.dsh-relay.localhost:4080'
const leaseId = 'L'.repeat(32)
const incoming = (connectionId) => ({
  type: 'incoming', connection_id: connectionId, lease_id: leaseId,
  authority, grant_hash: 'A'.repeat(43), expires_at: Date.now() + 60_000,
})

function fixture(t, loginProvider = 'google', pairWrites = false) {
  const directory = mkdtempSync(join(tmpdir(), 'bridge-test-cert-'))
  t.after(() => rmSync(directory, { force: true, recursive: true }))
  const handlers = new Map()
  const wire = []
  const frames = new EventEmitter()
  const config = { web: { hub_url: hub, device_id: 'fixture', token, login_provider: loginProvider } }
  const json = (res, status, body) => Object.assign(res, { status, body })
  const originalFetch = globalThis.fetch
  const originalWebSocket = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket')
  let devices = () => ({ control_ready: true, devices: [] })
  let hostRegistrationAvailable = true
  let disposer
  const hubRequests = []

  class FixtureWebSocket extends EventTarget {
    constructor(url) {
      super()
      assert.equal(url.href, 'wss://hub.fixture.test/api/v1/web/relay')
      this.readyState = 0
      queueMicrotask(() => {
        if (this.readyState !== 0) return
        this.readyState = 1
        this.dispatchEvent(new Event('open'))
      })
    }

    receive(frame) {
      this.dispatchEvent(Object.assign(new Event('message'), { data: JSON.stringify(frame) }))
    }

    send(text) {
      assert.equal(this.readyState, 1)
      const frame = JSON.parse(text)
      if (!this.first) {
        this.first = frame
        wire.push({ socket: this, frame })
        frames.emit('sent')
        if (frame.type === 'host' && hostRegistrationAvailable) queueMicrotask(() => this.receive({ type: 'ready' }))
      } else queueMicrotask(() => this.peer?.receive(frame))
    }

    close() {
      // No close notification to the remote peer: revocation must not need
      // an acknowledgement, even when the network has stopped responding.
      this.readyState = 3
    }
  }

  Object.defineProperty(globalThis, 'WebSocket', { configurable: true, writable: true, value: FixtureWebSocket })
  globalThis.fetch = async (url, init) => {
    hubRequests.push({ url, method: init.method })
    assert.equal(init.headers.authorization, 'Bearer ' + token)
    if (url === hub + '/api/v1/web/relay/enroll') return { ok: true, text: async () => '{"enrolled":true}' }
    if (url === hub + '/api/v1/web/presence') return { ok: true, text: async () => '{}' }
    assert.equal(new URL(url).pathname, '/api/v1/web/relay/devices')
    const data = await devices()
    return { ok: true, text: async () => JSON.stringify(data) }
  }
  function restart() {
    disposer?.()
    disposer = registerWebAccess({
      ctx: { webServer: {
        protocol: 'http:', port: 3080, getOrigin: () => local,
        register({ path, handler }) { handlers.set(path, handler); return () => handlers.delete(path) },
      } },
      getConfig: () => config, stateDirectory: directory,
      saveIdentity(identity) { assert.ok(pairWrites, 'control permission must not persist'); config.web = identity },
      json,
      readBody: async req => req.body,
      guard(req, res, opts) {
        assert.deepEqual(opts, { requireHeader: true })
        if (req.owner && req.headers['x-cross-device'] === '1') return true
        json(res, 403, { error: { code: 'forbidden' } })
        return false
      },
    })
  }
  restart()
  t.after(() => {
    disposer()
    globalThis.fetch = originalFetch
    if (originalWebSocket) Object.defineProperty(globalThis, 'WebSocket', originalWebSocket)
    else delete globalThis.WebSocket
  })

  return {
    restart, wire, hubRequests, directory,
    setDevices: create => { devices = create },
    setHostRegistrationAvailable: value => { hostRegistrationAvailable = value },
    async call(path, body, options = {}) {
      const res = {}
      const { owner = true, origin = local, header = '1', address = '127.0.0.1' } = options
      await handlers.get('/api/cross-device/web/' + path)({
        method: body === undefined ? 'GET' : 'POST', body, owner,
        headers: { origin, host: '127.0.0.1:3080', 'x-cross-device': header },
        socket: { remoteAddress: address },
      }, res)
      return res
    },
    async sent(type, ordinal = 0) {
      const signal = AbortSignal.timeout(5000)
      for (;;) {
        const item = wire.filter(({ frame }) => frame.type === type)[ordinal]
        if (item) return item
        await once(frames, 'sent', { signal })
      }
    },
  }
}

const ok = { status: 200, body: { ok: true } }
const enable = { enabled: true }
const disable = { enabled: false }
const errorCode = result => result.body.error.code

async function assertStatus(bridge, normal, portalEnabled) {
  const res = await bridge.call('status')
  assert.equal(res.status, 200)
  assert.equal(res.body.remote_control_enabled, normal)
  assert.equal(res.body.portal_access_enabled, portalEnabled)
  return res.body
}

function linkedStream(bridge, ordinal, abort) {
  const viewerOrdinal = bridge.wire.filter(({ frame }) => frame.type === 'viewer').length
  const pending = connectRelayStream(hub, { type: 'viewer', token, lease_id: leaseId }, abort.signal)
  return Promise.all([bridge.sent('join', ordinal), bridge.sent('viewer', viewerOrdinal)]).then(([join, viewer]) => {
    join.socket.peer = viewer.socket
    viewer.socket.peer = join.socket
    join.socket.receive({ type: 'connected' })
    viewer.socket.receive({ type: 'connected' })
    return pending
  })
}

async function enter(bridge, registration, ordinal, abort) {
  registration.socket.receive({ ...incoming((ordinal + 1).toString().repeat(32)), portal: true })
  const stream = await linkedStream(bridge, ordinal, abort)
  const socket = await relayClientTls(stream, registration.frame.fingerprint)
  const reply = once(socket, 'data', { signal: AbortSignal.timeout(3000) })
  socket.write('GET /dsh-relay-enter HTTP/1.1\r\nHost: ' + authority + '\r\n\r\n')
  assert.match((await reply)[0].toString(), /^HTTP\/1\.1 200 OK/)
  return { socket, join: await bridge.sent('join', ordinal) }
}

test('automatic Google host keeps browser portal opt-in local and owner-guarded', async (t) => {
  const bridge = fixture(t)
  await assertStatus(bridge, true, false)
  assert.equal(errorCode(await bridge.call('portal-control', enable, { owner: false })), 'forbidden')
  assert.equal(errorCode(await bridge.call('portal-control', enable, { header: '' })), 'forbidden')
  assert.equal(errorCode(await bridge.call('portal-control', enable, { origin: hub })), 'local_control_only')
  assert.equal(errorCode(await bridge.call('portal-control', disable, { address: '192.0.2.1' })), 'local_control_only')
  assert.equal(errorCode(await bridge.call('portal-control', { enabled: 'true' })), 'invalid_body')
  assert.deepEqual(await bridge.call('portal-control', disable), ok)
  const normal = await bridge.sent('host')
  assert.equal(normal.frame.portal_access, undefined)
  await assertStatus(bridge, true, false)
})

test('legacy identities cannot enable portal sharing', async (t) => {
  // A joined identity without a Google binding has no sharing permissions.
  const unbound = fixture(t, 'legacy')
  await assertStatus(unbound, false, false)
  assert.equal(errorCode(await unbound.call('portal-control', enable)), 'google_binding_required')
  assert.equal(unbound.wire.length, 0)
})

test('abort immediately after the relay handshake rejects before returning a stream', async (t) => {
  const bridge = fixture(t)
  const abort = new AbortController()
  const pending = connectRelayStream(hub, { type: 'viewer', token, lease_id: leaseId }, abort.signal)
  const viewer = await bridge.sent('viewer')
  viewer.socket.receive({ type: 'connected' })
  abort.abort()
  await assert.rejects(pending, { message: 'relay_closed' })
  assert.equal(viewer.socket.readyState, 3)
})

test('portal control rotates the wire registration and kills live and pending local leases', { timeout: 12000 }, async (t) => {
  const bridge = fixture(t)
  const viewer = new AbortController()
  t.after(() => viewer.abort())
  await assertStatus(bridge, true, false)
  const normal = await bridge.sent('host')
  const { fingerprint, ...initial } = normal.frame
  assert.match(fingerprint, /^[a-f0-9]{64}$/)
  assert.deepEqual(initial, { type: 'host', token, mux: true, paired: true, route_proofs: true, account_events: true })
  await assertStatus(bridge, true, false)

  normal.socket.receive({ ...incoming('A'.repeat(32)), portal: true })
  const denied = await bridge.sent('join', 0)
  denied.socket.receive({ type: 'connected' })
  await new Promise(setImmediate)
  assert.equal(denied.socket.readyState, 3, 'portal tag cannot bypass the local sharing switch')
  assert.deepEqual(await bridge.call('portal-control', enable), ok)
  assert.equal(normal.socket.readyState, 3)
  const portal = await bridge.sent('host', 1)
  assert.deepEqual(portal.frame, { type: 'host', token, fingerprint: portal.frame.fingerprint, portal_access: true, mux: true, paired: true, route_proofs: true, account_events: true })
  const active = await enter(bridge, portal, 1, viewer)
  portal.socket.receive(incoming('P'.repeat(32)))
  const pending = await bridge.sent('join', 2)
  assert.deepEqual(await bridge.call('portal-control', enable), ok)
  assert.equal(portal.socket.readyState, 1, 'setting same permission is idempotent')
  await assertStatus(bridge, true, true)

  let finishStatus
  bridge.setDevices(() => new Promise(resolve => { finishStatus = resolve }))
  const delayed = bridge.call('status')
  const previousCalls = bridge.hubRequests.length
  bridge.setDevices(() => { throw Error('relay_unavailable') })
  bridge.setHostRegistrationAvailable(false)
  assert.deepEqual(await bridge.call('portal-control', disable), ok)
  assert.equal(bridge.hubRequests.length, previousCalls, 'revocation never calls the Hub REST API')
  assert.equal(portal.socket.readyState, 3)
  assert.equal(active.join.socket.readyState, 3)
  assert.equal(pending.socket.readyState, 3)
  const reset = await bridge.sent('host', 2)
  assert.deepEqual(reset.frame, { type: 'host', token, fingerprint: reset.frame.fingerprint, mux: true, paired: true, route_proofs: true, account_events: true })
  finishStatus({ control_ready: true, devices: [] })
  const lateStatus = (await delayed).body
  assert.equal(lateStatus.portal_access_enabled, false, 'slow status reflects current local consent')
  assert.equal(lateStatus.control_ready, false, 'revocation succeeds without waiting for a replacement Hub registration')
  assert.equal((await assertStatus(bridge, true, false)).web_error, 'relay_unavailable')
  portal.socket.receive(incoming('S'.repeat(32)))
  await new Promise(setImmediate)
  assert.equal(bridge.wire.filter(({ frame }) => frame.type === 'join').length, 3, 'revoked control ignores new incoming frames')

  bridge.setHostRegistrationAvailable(true)
  assert.deepEqual(await bridge.call('portal-control', enable), ok)
  const next = await bridge.sent('host', 3)
  assert.equal(next.frame.portal_access, true)
  const secondary = await enter(bridge, next, 3, viewer)
  bridge.restart()
  assert.equal(next.socket.readyState, 3)
  assert.equal(secondary.join.socket.readyState, 3)
  const restarted = await bridge.sent('host', 4)
  assert.equal(restarted.frame.fingerprint, fingerprint)
  assert.equal(Object.hasOwn(restarted.frame, 'portal_access'), false)
  await assertStatus(bridge, true, false)
})

test('first ciphertext arriving with the connected notification survives rendezvous', async t => {
  const bridge = fixture(t)
  const bytes = Buffer.from([0x16, 3, 1, 0xff])
  for (const [ordinal, mux] of [false, true].entries()) {
    const abort = new AbortController()
    const pending = connectRelayStream(hub, { type: 'viewer', token, lease_id: leaseId, ...(mux && { mux }) }, abort.signal)
    const { socket } = await bridge.sent('viewer', ordinal)
    socket.receive({ type: 'connected' })
    if (mux) socket.dispatchEvent(Object.assign(new Event('message'), { data: Uint8Array.from(bytes).buffer }))
    else socket.receive({ type: 'data', data: bytes.toString('base64') })
    const stream = await pending
    assert.deepEqual(stream.read(), bytes)
    abort.abort()
  }
})

test('pairing is local, Google scoped and requires explicit removal before a key change', async t => {
  const bridge = fixture(t, 'google', true)
  const device = { device_id: 'peer', device_name: 'peer', status: 'online' }
  const publicIdentity = { hub_url: hub, device_id: 'peer' }
  const first = pairingCard(publicIdentity, { fingerprint: 'a'.repeat(64) })
  const replacement = pairingCard(publicIdentity, { fingerprint: 'b'.repeat(64) })
  const enroll = card => ({ device_id: 'peer', card })
  assert.equal(errorCode(await bridge.call('pair/card', {}, { origin: hub })), 'local_control_only')
  assert.equal(errorCode(await bridge.call('pair/peer', enroll(first), { address: '192.0.2.1' })), 'local_control_only')
  assert.equal(errorCode(await bridge.call('pair/peer', enroll(first))), 'device_not_found')
  bridge.setDevices(() => ({ devices: [device] }))
  assert.deepEqual(await bridge.call('pair/peer', enroll(first)), ok)
  assert.equal((await bridge.call('status')).body.devices[0].paired, true)
  assert.equal(errorCode(await bridge.call('pair/peer', enroll(replacement))), 'peer_key_changed')
  assert.deepEqual(await bridge.call('pair/peer', { device_id: 'peer', remove: true }), ok)
  assert.equal((await bridge.call('status')).body.devices[0].paired, false)
  assert.deepEqual(await bridge.call('pair/peer', enroll(replacement)), ok)
})

test('VPN preferences stay local, require a current owner origin, and survive restart', async t => {
  const bridge = fixture(t, 'google', true)
  const dir = join(bridge.directory, 'vpn', 'office')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  writeFileSync(join(dir, 'profile.json'), JSON.stringify({ label: 'Office', private_field: 'never-export' }))
  const device = { device_id: 'peer', device_name: 'Mac', status: 'offline', web_enabled: false }
  bridge.setDevices(() => ({ devices: [device] }))
  const body = { device_id: 'peer', profile: 'office' }
  assert.equal((await bridge.call('vpn', body, { origin: 'https://other.example.test' })).status, 403)
  assert.equal((await bridge.call('vpn', body, { owner: false })).status, 403)
  assert.equal((await bridge.call('vpn', { ...body, profile: '../invalid' })).status, 400)
  assert.equal((await bridge.call('vpn', { ...body, device_id: 'unknown' })).status, 404)
  assert.deepEqual(await bridge.call('vpn', body), ok)
  bridge.restart()
  const { body: status } = await bridge.call('status')
  assert.deepEqual(status.vpn_profiles, [{ id: 'office', label: 'Office' }])
  assert.equal(status.devices[0].vpn_profile, 'office')
  assert.deepEqual(await bridge.call('vpn', { ...body, profile: '' }), ok)
  assert.equal((await bridge.call('status')).body.devices[0].vpn_profile, '')
})

test('VPN management requires a physical signed-in owner and never sends profile details to the Hub', async t => {
  const bridge = fixture(t)
  for (const path of ['vpn/detail', 'vpn/save']) {
    assert.equal((await bridge.call(path, { id: '' }, { origin: 'https://other.example.test' })).status, 403)
    assert.equal((await bridge.call(path, { id: '' }, { owner: false })).status, 403)
  }
  const fresh = await bridge.call('vpn/detail', { id: '' })
  assert.equal(fresh.status, 200); assert.match(fresh.body.profile.id, /^vpn-[a-f0-9]{10}$/)
  assert.equal('password' in fresh.body.profile || 'psk' in fresh.body.profile, false)
  assert.equal((await bridge.call('vpn/detail', { id: '../x' })).status, 400)
})
