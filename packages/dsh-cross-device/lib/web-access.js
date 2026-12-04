/** Google-bound discovery and automatic hosting for paired Macs. */
import { createHubClient } from './hub-client.js'
import { createGoogleWebLogin, GOOGLE_HANDOFF, serveGoogleHandoff } from './google-web.js'
import { manageVpnProfile } from './vpn-manager.js'
import { vpnProfiles, vpnDialer, vpnAddressFor } from './vpn.js'
import { stateReader } from './state-reader.js'
import { connectionLog } from './connection-log.js'
import { createRelayController } from './relay-control.js'

import { DEFAULT_FRP_LOCAL_PORT, frpEndpoint, loadDeviceCertificate, mergeEndpoint, pairingCard, readPairingCard } from './device-pair.js'
import { join } from 'node:path'
import { homedir } from 'node:os'

const LOCAL_API = '/api/cross-device/web'
const HUB_API = '/api/v1/web'
const HEARTBEAT_MS = 25_000
const DEVICE_ID = /^[a-zA-Z0-9_-]{1,200}$/
const TOKEN = /^[a-zA-Z0-9_.-]{24,256}$/

function failure(code, status = 400) {
  return Object.assign(new Error(code), { status })
}

function errorCode(err) {
  return typeof err?.message === 'string' && /^[a-z0-9_]{1,64}$/.test(err.message)
    ? err.message : 'hub_unavailable'
}

function parseUrl(value) {
  if (typeof value !== 'string') return null
  const raw = value.trim()
  if (raw.length > 2048 || !/^https?:\/\/[^/]/i.test(raw) || /[@?#\\\s\u0000-\u001f\u007f]/.test(raw)) return null
  try {
    return new URL(raw)
  } catch {
    return null
  }
}

function hubRoot(value) {
  const url = parseUrl(value)
  if (!url || url.pathname !== '/' ||
      (url.protocol !== 'https:' && !['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname))) return null
  return url.origin
}

function identityOf(config) {
  const identity = config.web
  if (!identity || !hubRoot(identity.hub_url) ||
      typeof identity.device_id !== 'string' || !DEVICE_ID.test(identity.device_id) ||
      typeof identity.token !== 'string' || !TOKEN.test(identity.token)) return null
  return identity
}

export function registerWebAccess({ ctx, getConfig, saveIdentity, json, readBody, guard, defaultHub, notifyEnrollment, stateDirectory = join(homedir(), '.dsh', 'cross-device') }) {
  let stopped = false
  let mutable = false
  let heartbeat = Promise.resolve()
  const disposers = []
  let cached
  const log = connectionLog(stateDirectory)
  const readDevices = stateReader(log, 'presence')
  const pairing = {
    log, notifyEnrollment, forgetRevoked,
    async enroll(owner, fingerprint) {
      try { return await request(owner.hub, owner.token, 'POST', '/relay/enroll', { fingerprint }) }
      catch (err) { if (err.status === 404) return null; throw err }
    },
    trust(owner, id, fingerprint) {
      const current = requireGoogleIdentity()
      if (current.device_id !== owner.deviceId || current.token !== owner.token || current.hub_url !== owner.hub ||
          !DEVICE_ID.test(id) || current.blocked_peers?.includes(id)) throw failure('device_not_paired', 403)
      const existing = pairing.peer(id)
      if (!/^[a-f0-9]{64}$/.test(fingerprint) || existing && existing.fingerprint !== fingerprint) throw failure('peer_key_changed', 409)
      if (existing) return existing
      const peers = current.paired_peers || []
      if (peers.length >= 128) throw failure('pair_limit', 409)
      const peer = { device_id: id, fingerprint, endpoint: '' }
      saveIdentity({ ...current, paired_peers: [...peers, peer] })
      log('pair.enrolled')
      return peer
    },
    updateEndpoint(owner, peer, endpoint, revision) {
      const current = requireGoogleIdentity()
      const known = current.paired_peers?.find(p => p.device_id === peer.device_id)
      if (hubRoot(current.hub_url) !== owner.hub || current.device_id !== owner.deviceId ||
          known?.fingerprint !== peer.fingerprint) throw failure('device_not_paired', 403)
      const updated = mergeEndpoint(known, endpoint, revision)
      if (updated !== known) saveIdentity({ ...current, paired_peers: current.paired_peers.map(p => p === known ? updated : p) })
      return updated
    },
    addressFor: address => vpnAddressFor(stateDirectory, address),
    vpn(owner, peer) {
      const identity = requireGoogleIdentity()
      if (owner.token !== identity.token) throw failure('web_busy', 409)
      const id = identity.vpn_routes?.find(r => r.device_id === peer.device_id)?.profile
      if (id) return vpnDialer(vpnProfiles(stateDirectory).find(p => p.id === id), peer)
    },
    localPort: Number(process.env.DSH_BRIDGE_FRP_LOCAL_PORT || DEFAULT_FRP_LOCAL_PORT),
    frpRevision: () => identityOf(getConfig())?.frp_revision || 0,
    frpEndpoint: () => identityOf(getConfig())?.frp_endpoint || '',
    peer: id => identityOf(getConfig())?.paired_peers?.find(p => p.device_id === id),
    certificate(identity) {
      const key = JSON.stringify([identity.hub, identity.deviceId])
      if (cached?.key !== key) {
        const promise = loadDeviceCertificate(stateDirectory, identity.hub, identity.deviceId)
        cached = { key, promise }
        promise.catch(() => { if (cached?.promise === promise) cached = null })
      }
      return cached.promise
    },
  }
  const relay = createRelayController(ctx, pairing)

  function forgetRevoked(owner) {
    if (stopped || identityOf(getConfig())?.token !== owner.token) return
    relay.signOut()
    saveIdentity(null)
    log('device.signed_out')
  }

  function relayIdentity(identity) {
    return { hub: hubRoot(identity.hub_url), token: identity.token, deviceId: identity.device_id }
  }

  function deviceName() {
    const name = getConfig().device_name
    return (typeof name === 'string' && name.trim() || 'DSH').slice(0, 200)
  }

  function request(hub, token, method, endpoint, body) {
    return createHubClient({ getConfig: () => ({ hub_url: hub, hub_token: token }), redirect: 'error' })
      .request(method, HUB_API + endpoint, body, { authenticated: token !== undefined })
  }

  function forDevice(identity, method, endpoint, body) {
    return request(hubRoot(identity.hub_url), identity.token, method, endpoint, body)
  }

  function publishPresence() {
    // Serialize presence updates; the new plugin never publishes a direct URL.
    const pending = heartbeat.then(async () => {
      if (stopped) return
      const config = getConfig()
      const identity = identityOf(config)
      if (identity) {
        await forDevice(identity, 'POST', '/presence', {
          device_name: deviceName(), web_url: null,
        })
      }
    })
    heartbeat = pending.catch(() => {})
    return pending
  }

  function announceIdentity() {
    if (stopped) return
    const identity = identityOf(getConfig())
    if (identity?.login_provider === 'google') relay.enable(relayIdentity(identity))
    void publishPresence().catch(() => {})
  }

  function receiveIdentity(hub, result, provider = null) {
    if (typeof result?.device_id !== 'string' || !DEVICE_ID.test(result.device_id) ||
        typeof result.token !== 'string' || !TOKEN.test(result.token)) {
      throw failure('invalid_hub_response', 502)
    }
    saveIdentity({ hub_url: hub, device_id: result.device_id, token: result.token,
      ...(provider ? { login_provider: provider } : {}) })
    announceIdentity()
  }

  const google = createGoogleWebLogin({
    normalizeHub: hubRoot,
    savedHub: () => getConfig().hub_url || defaultHub,
    currentIdentity: () => identityOf(getConfig()),
    deviceName, request,
    accept(hub, reply, existing) {
      if (!existing) return receiveIdentity(hub, reply, 'google')
      if (reply?.device_id !== existing.device_id || reply.token !== undefined) {
        throw failure('invalid_hub_response', 502)
      }
      const next = { ...existing, login_provider: 'google' }
      saveIdentity(next)
      announceIdentity()
    },
  })

  async function status() {
    const config = getConfig()
    const identity = identityOf(config)
    const syncHub = hubRoot(config.hub_url || defaultHub)
    const result = {
      joined: Boolean(identity),
      login_provider: identity?.login_provider === 'google' ? 'google' : null,
      hub_url: identity?.hub_url || syncHub || '',
      device_name: deviceName(),
      frp_endpoint: identity?.frp_endpoint || '',
      frp_local_port: pairing.localPort,
      devices: [],
    }
    const localControl = (hubReady = false) => ({
      remote_control_enabled: relay.enabled(),
      portal_access_enabled: relay.portalAccessEnabled(),
      control_ready: hubReady && relay.ready(),
      ...(relay.error() ? { control_error: errorCode({ message: relay.error() }) } : {}),
    })
    if (identity?.login_provider !== 'google') return { ...result, ...localControl() }
    result.vpn_profiles = vpnProfiles(stateDirectory).map(({ id, label }) => ({ id, label }))
    let data
    try {
      data = await readDevices(JSON.stringify([identity.hub_url, identity.token]),
        cursor => forDevice(identity, 'GET', '/relay/devices?since=' + encodeURIComponent(cursor)))
      if (!Array.isArray(data?.devices)) throw failure('invalid_hub_response', 502)
    } catch (err) {
      if (err.status === 401 && err.message === 'unauthorized' && identityOf(getConfig())?.token === identity.token) {
        forgetRevoked(identity)
        return { ...result, joined: false, login_provider: null, ...localControl() }
      }
      // Keep local sharing controls available even when the Hub is unreachable.
      // Do not return stale peers or fall back to the unscoped sync sidebar.
      return { ...result, ...localControl(), web_error: err?.status === 404 ? 'relay_not_ready' : errorCode(err) }
    }
    result.devices = data.devices.filter(d =>
      typeof d?.device_id === 'string' && DEVICE_ID.test(d.device_id) && d.device_id !== identity.device_id &&
      typeof d.device_name === 'string' && (d.status === 'online' || d.status === 'offline'),
    ).map(d => ({
      device_id: d.device_id, device_name: d.device_name, status: d.status,
      vpn_profile: identity.vpn_routes?.find(r => r.device_id === d.device_id)?.profile || '',
      web_enabled: d.web_enabled === true,
      account_device: Boolean(d.fingerprint), enrolled_at: d.enrolled_at,
      paired: !identity.blocked_peers?.includes(d.device_id) && (pairing.peer(d.device_id)
        ? !d.fingerprint || pairing.peer(d.device_id).fingerprint === d.fingerprint : /^[a-f0-9]{64}$/.test(d.fingerprint)), route: relay.route(d.device_id), diagnostics: relay.diagnostics(d.device_id),
    }))
    return { ...result, ...localControl(data.control_ready === true) }
  }

  function requireGoogleIdentity() {
    const identity = identityOf(getConfig())
    if (identity?.login_provider !== 'google') throw failure('google_binding_required', 403)
    return identity
  }

  function requireLocalControl(req) {
    const localHosts = ['127.0.0.1', 'localhost', '[::1]']
    const localAddresses = ['127.0.0.1', '::1', '::ffff:127.0.0.1']
    const origin = parseUrl(req.headers.origin)
    if (!origin || origin.origin !== req.headers.origin || !localHosts.includes(origin.hostname) ||
        origin.protocol !== ctx.webServer.protocol || origin.host !== req.headers.host ||
        Number(origin.port || (origin.protocol === 'https:' ? '443' : '80')) !== ctx.webServer.port ||
        !localAddresses.includes(req.socket.remoteAddress)) {
      throw failure('local_control_only', 403)
    }
  }

  function setPortalControl(body, req) {
    requireLocalControl(req)
    if (typeof body.enabled !== 'boolean') throw failure('invalid_body')
    const identity = requireGoogleIdentity()
    relay.setPortalAccess(relayIdentity(identity), body.enabled)
    return { ok: true }
  }

  async function open(body) {
    const identity = requireGoogleIdentity()
    if (typeof body.device_id !== 'string' || !DEVICE_ID.test(body.device_id) || body.device_id === identity.device_id) {
      throw failure('invalid_device_id')
    }
    return relay.open(relayIdentity(identity), body.device_id,
      data => forDevice(identity, 'POST', '/relay/open?route_proof=1&renew=1', data),
      data => forDevice(identity, 'POST', '/relay/close', data),
      data => forDevice(identity, 'POST', '/relay/renew', data))
  }

  function register(path, method, handler, mutation = false) {
    disposers.push(ctx.webServer.register({
      kind: 'exact', path: LOCAL_API + path,
      handler: async (req, res) => {
        if (!guard(req, res, { requireHeader: true })) return
        if (req.method !== method) return json(res, 405, { error: { code: 'method_not_allowed' } })
        if (mutation && mutable) return json(res, 409, { error: { code: 'web_busy' } })
        if (mutation) mutable = true
        try {
          let body
          if (method === 'POST') {
            body = await readBody(req).catch(() => { throw failure('invalid_body') })
            if (!body || typeof body !== 'object' || Array.isArray(body)) throw failure('invalid_body')
          }
          json(res, 200, await handler(body, req, res))
        } catch (err) {
          const status = Number.isInteger(err?.status) && err.status >= 400 && err.status < 600 ? err.status : 502
          json(res, status, { error: { code: errorCode(err) } })
        } finally {
          if (mutation) mutable = false
        }
      },
    }))
  }

  register('/vpn/detail', 'POST', async (body, req) => {
    requireLocalControl(req)
    const current = requireGoogleIdentity()
    const profile = await manageVpnProfile(stateDirectory, body, false)
    const peers = (current.paired_peers || []).filter(p => !(current.blocked_peers || []).includes(p.device_id))
      .map(({ device_id, fingerprint }) => ({ device_id, fingerprint }))
    return { profile, peers }
  })
  register('/vpn/save', 'POST', (body, req) => {
    requireLocalControl(req)
    requireGoogleIdentity()
    return manageVpnProfile(stateDirectory, body, true)
  })
  register('/vpn', 'POST', async (body, req) => {
    requireLocalControl(req)
    const identity = requireGoogleIdentity()
    const id = body.device_id
    if (typeof id !== 'string' || !DEVICE_ID.test(id) || id === identity.device_id) throw failure('invalid_device_id')
    const profile = body.profile
    if (profile !== '' && !vpnProfiles(stateDirectory).some(p => p.id === profile)) throw failure('invalid_vpn_profile')
    const rows = await forDevice(identity, 'GET', '/relay/devices')
    if (!rows?.devices?.some(d => d.device_id === id)) throw failure('device_not_found', 404)
    const current = requireGoogleIdentity()
    if (current.token !== identity.token) throw failure('web_busy', 409)
    const routes = (current.vpn_routes || []).filter(r => r.device_id !== id)
    if (profile) routes.push({ device_id: id, profile })
    saveIdentity({ ...current, vpn_routes: routes })
    return { ok: true }
  }, true)
  register('/pair/card', 'POST', async (_body, req) => {
    requireLocalControl(req)
    const identity = requireGoogleIdentity()
    return { card: pairingCard(identity, await pairing.certificate(relayIdentity(identity))) }
  })
  register('/pair/frp', 'POST', (body, req) => {
    requireLocalControl(req)
    const identity = requireGoogleIdentity()
    const endpoint = frpEndpoint(body.endpoint)
    if (endpoint && (!Number.isInteger(pairing.localPort) || pairing.localPort < 1024 || pairing.localPort > 65535)) {
      throw failure('invalid_frp_endpoint')
    }
    if (identity.frp_endpoint !== endpoint) {
      saveIdentity({ ...identity, frp_endpoint: endpoint, frp_revision: Math.max(Date.now(), (identity.frp_revision || 0) + 1) })
      log('endpoint.configured')
      relay.reset()
    }
    return { ok: true }
  }, true)
  register('/pair/peer', 'POST', async (body, req) => {
    requireLocalControl(req)
    const identity = requireGoogleIdentity()
    const id = body.device_id
    if (typeof id !== 'string' || !DEVICE_ID.test(id) || id === identity.device_id) throw failure('invalid_device_id')
    let next
    if (body.remove !== true) {
      next = readPairingCard(body.card, identity.hub_url, id)
      const known = pairing.peer(id)
      if (known && known.fingerprint !== next.fingerprint) throw failure('peer_key_changed', 409)
      if (!known && (identity.paired_peers?.length || 0) >= 128) throw failure('pair_limit', 409)
      const rows = await forDevice(identity, 'GET', '/relay/devices')
      if (!rows?.devices?.some(row => row.device_id === id)) throw failure('device_not_found', 404)
    }
    const current = requireGoogleIdentity()
    if (current.device_id !== identity.device_id || current.token !== identity.token) throw failure('web_busy', 409)
    const peers = (current.paired_peers || []).filter(p => p.device_id !== id)
    if (next) {
      const latest = current.paired_peers?.find(p => p.device_id === id)
      peers.push(latest?.endpoint_revision !== undefined ? latest : next)
    }
    const blocked = (current.blocked_peers || []).filter(peer => peer !== id)
    if (!next && !blocked.includes(id)) blocked.push(id)
    saveIdentity({ ...current, paired_peers: peers, blocked_peers: blocked })
    log(next ? 'pair.saved' : 'pair.removed')
    relay.reset()
    return { ok: true }
  }, true)
  register('/revoke', 'POST', async (body, req) => {
    requireLocalControl(req)
    const identity = requireGoogleIdentity()
    if (!DEVICE_ID.test(body.device_id) || body.device_id === identity.device_id) throw failure('invalid_device_id')
    await forDevice(identity, 'POST', '/relay/revoke', { device_id: body.device_id })
    const current = requireGoogleIdentity()
    if (current.token === identity.token) {
      saveIdentity({ ...current, paired_peers: (current.paired_peers || []).filter(p => p.device_id !== body.device_id) })
      relay.closeViews(body.device_id)
    }
    log('device.revoked')
    return { ok: true }
  }, true)
  register('/status', 'GET', status)
  register('/portal-control', 'POST', setPortalControl)
  register('/open', 'POST', open)
  register('/google/start', 'POST', google.start, true)
  register('/google/complete', 'POST', google.complete, true)
  disposers.push(ctx.webServer.register({ kind: 'exact', path: GOOGLE_HANDOFF, handler: serveGoogleHandoff }))

  const timer = setInterval(() => void publishPresence().catch(() => {}), HEARTBEAT_MS)
  timer.unref?.()
  announceIdentity()
  return () => {
    stopped = true
    relay.close()
    google.dispose()
    clearInterval(timer)
    for (const dispose of disposers) dispose()
  }
}
