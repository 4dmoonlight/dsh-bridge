import { createHash, randomBytes } from 'node:crypto'
import { networkInterfaces } from 'node:os'
import { signEndpoint, verifiedEndpoint } from './device-pair.js'
import { failureReason, connectionId } from './connection-log.js'
import { setMaxListeners } from 'node:events'
import { createServer } from 'node:net'
import { connectRelayStream, createRelayCertificate, registerRelayHost, relayClientTls, relayError, relayServerTls } from './relay-transport.js'
import { acceptMux, createMuxClient } from './relay-mux.js'
import { startStcpHost, connectStcp } from './stcp.js'
import { startLocalFrpc } from './frp-client.js'
import { createPairedHost, dialPaired } from './paired-transport.js'
import { createRelayTarget } from './relay-target.js'

const ID = /^[A-Za-z0-9_-]{20,100}$/
const FINGERPRINT = /^[a-f0-9]{64}$/
const HASH = /^[A-Za-z0-9_-]{43}$/
const MAX_LEASE_MS = 30 * 60 * 1000
const MAX_CONNECTIONS = 12
const MAX_VIEWS = 6
const MAX_INCOMING = 24
const BIND_HOST = '127.0.0.1'
const IDLE_VIEW_MS = 60_000
const LOCAL_ENTRY = '/dsh-relay-enter'

function validExpiry(expires) {
  const now = Date.now()
  return Number.isSafeInteger(expires) && expires > now && expires <= now + MAX_LEASE_MS + 60_000
}

function validLease(frame) {
  return typeof frame.lease_id === 'string' && ID.test(frame.lease_id) && typeof frame.authority === 'string' &&
    /^[a-f0-9]{32}\.dsh-relay\.localhost:[1-9]\d{0,4}$/.test(frame.authority) &&
    Number(frame.authority.split(':')[1]) <= 65535 &&
    typeof frame.grant_hash === 'string' && HASH.test(frame.grant_hash) && validExpiry(frame.expires_at)
}

function validIncoming(frame) {
  return frame.type === 'incoming' && typeof frame.connection_id === 'string' && ID.test(frame.connection_id) && validLease(frame)
}

export function createRelayController(ctx, pairing) {
  let control = null
  let closed = false
  const views = new Set()
  const histories = new Map()
  const log = pairing?.log || (() => {})

  function routeHistory(peer) {
    let network = ''
    try {
      network = Object.values(networkInterfaces()).flat().filter(a => a && !a.internal)
        .map(a => a.address).sort().join(',')
    } catch { /* The timed cooldown still expires if the OS cannot enumerate interfaces. */ }
    const key = JSON.stringify([peer.fingerprint, peer.endpoint, network])
    let state = histories.get(peer.device_id)
    if (state?.key !== key) {
      if (histories.size >= 128) histories.delete(histories.keys().next().value)
      state = { key, failures: 0 }
      histories.set(peer.device_id, state)
    }
    return state
  }

  function disable() {
    const current = control
    control = null
    if (!current) return
    stopConnection(current)
    if (current.timer) clearTimeout(current.timer)
  }

  function stopConnection(current) {
    current.ready = false
    current.target?.close()
    current.target = null
    current.pairedHost = null
    const abort = current.abort
    current.abort = null
    abort?.abort()
  }

  async function acceptIncoming(current, abort, certificate, frame) {
    if (control !== current || abort.signal.aborted || !current.target || current.incoming >= MAX_INCOMING) return
    current.incoming++
    let raw, socket
    try {
      raw = await connectRelayStream(current.identity.hub, {
        type: 'join', token: current.identity.token, connection_id: frame.connection_id, ...(frame.mux === true && { mux: true }),
      }, abort.signal)
      if (pairing && frame.portal !== true) {
        if (frame.mux !== true || !current.pairedHost) throw relayError('paired_plugin_required')
        await current.pairedHost.accept(raw, frame.lease_id)
        current.incoming--
        return
      }
      if (pairing && !current.portalAccess) throw relayError('portal_not_enabled')
      socket = await relayServerTls(raw, certificate)
      if (control !== current || abort.signal.aborted || !current.target) throw relayError('relay_closed')
      const route = frame.portal === true ? 'portal' : 'hub'
      if (frame.mux === true) {
        acceptMux(socket, stream => {
          if (control !== current || abort.signal.aborted || current.incoming >= MAX_INCOMING) return stream.destroy()
          current.incoming++
          stream.once('close', () => { current.incoming-- })
          current.target.accept(frame, stream, route)
        })
      } else current.target.accept(frame, socket, route)
      if (!socket.destroyed) {
        socket.once('close', () => { current.incoming-- })
        return
      }
    } catch {
      raw?.destroy()
      socket?.destroy()
    }
    current.incoming--
  }

  function ensureLoopback() {
    const local = new URL(ctx.webServer.getOrigin())
    if (!['127.0.0.1', '[::1]'].includes(local.hostname)) throw relayError('relay_requires_loopback', 409)
  }

  async function connectControl(current) {
    if (control !== current) return
    current.timer = null
    const abort = new AbortController()
    setMaxListeners(MAX_INCOMING + 2, abort.signal)
    current.abort = abort
    const retry = () => {
      if (control !== current || current.abort !== abort) return
      stopConnection(current)
      current.registration = null
      current.reconnecting = true
      current.delay = Math.min(30000, current.delay * 2)
      current.timer = setTimeout(() => { void connectControl(current) }, current.delay)
      current.timer.unref?.()
    }
    try {
      ensureLoopback()
      if (typeof WebSocket !== 'function') throw relayError('relay_not_supported', 503)
      const certificate = await (current.certificate ??= (pairing ? pairing.certificate(current.identity) : createRelayCertificate()).catch(error => {
        current.certificate = null
        throw error
      }))
      if (control !== current || abort.signal.aborted) return
      current.target = createRelayTarget(ctx)
      current.error = null
      let registration
      if (pairing) {
        registration = current.registration ?? await pairing.enroll?.(current.identity, certificate.fingerprint)
        if (control !== current || abort.signal.aborted) return
        current.registration = registration
        current.pairedHost = createPairedHost({ certificate, peer: pairing.peer, addressFor: pairing.addressFor, target: current.target, signal: abort.signal, log })
        const endpoint = pairing.frpEndpoint()
        if (endpoint || registration?.stcp) {
          try {
            const port = await current.pairedHost.listen(endpoint ? pairing.localPort : 0)
            if (registration?.stcp) {
              const failed = () => { if (!abort.signal.aborted) current.error = 'frp_client_unavailable' }
              startStcpHost(registration.stcp, port, abort.signal, failed)
            }
            if (endpoint) {
              await startLocalFrpc({ endpoint, port, deviceId: current.identity.deviceId, signal: abort.signal,
                onError: () => { current.error = 'frp_client_unavailable' } })
            }
          } catch (err) {
            current.error = ['frp_mobile_port_in_use', 'frp_client_unavailable'].includes(err.message) ? err.message : 'frp_listener_unavailable'
          }
          if (control !== current || abort.signal.aborted) return
        }
      }
      await registerRelayHost(current.identity.hub, current.identity.token, certificate.fingerprint, {
        portalAccess: current.portalAccess, paired: Boolean(pairing), stcp: Boolean(registration?.stcp), accountEvents: registration?.enrolled === true,
        leaseRenewal: registration?.lease_renewal === true,
        signal: abort.signal,
        onFrame(frame, ws) {
          if (control !== current || abort.signal.aborted) return
          if (registration?.enrolled && frame.type === 'device_enrolled') {
            log('device.enrolled')
            pairing.notifyEnrollment?.()
            return
          }
          if (pairing && frame.type === 'paired_lease' && validLease(frame) && typeof frame.viewer_id === 'string') {
            if (registration?.enrolled && frame.viewer_fingerprint) {
              try { pairing.trust(current.identity, frame.viewer_id, frame.viewer_fingerprint) }
              catch { return }
            }
            if (current.pairedHost.add(frame) && frame.route_challenge === true) {
              const proof = signEndpoint(certificate, current.identity, frame, pairing.frpEndpoint(), pairing.frpRevision())
              ws.send(JSON.stringify({ type: 'endpoint_proof', lease_id: frame.lease_id, proof }))
            }
            return
          }
          if (pairing && frame.type === 'paired_close' && ID.test(frame.lease_id)) {
            current.pairedHost.closeLease(frame.lease_id)
            return
          }
          if (pairing && frame.type === 'paired_renew' && ID.test(frame.lease_id) && validExpiry(frame.expires_at)) {
            const accepted = current.pairedHost.renew(frame.lease_id, frame.expires_at)
            ws.send(JSON.stringify({ type: 'paired_renew_ack', lease_id: frame.lease_id, expires_at: frame.expires_at, accepted }))
            return
          }
          if (!validIncoming(frame)) throw relayError('relay_protocol_error')
          void acceptIncoming(current, abort, certificate, frame)
        },
        onClose(error) {
          if (error.message === 'device_revoked') { pairing?.forgetRevoked(current.identity); return }
          if (error.message === 'host_replaced') { if (control === current) disable(); return }
          current.error = error.message
          retry()
        },
      })
      if (control !== current || abort.signal.aborted) return
      if (current.reconnecting) {
        for (const history of histories.values()) { history.retryAt = 0; history.failures = 0 }
        current.reconnecting = false
      }
      log('host.ready')
      current.ready = true
      current.delay = 1000
    } catch (err) {
      if (err.status === 401 && err.message === 'unauthorized') { pairing?.forgetRevoked(current.identity); return }
      log('host.retry', { reason: failureReason(err) })
      current.error = err?.message || 'relay_unavailable'
      retry()
    }
  }

  function startControl(identity, portalAccess) {
    // Permission is immutable for a registration. Destroy local leases and
    // abort its streams before trying to connect the replacement generation.
    const registration = hasControlIdentity(identity) && control.ready ? control.registration : null
    disable()
    control = { identity, portalAccess, registration, abort: null, target: null, certificate: null, delay: 1000, timer: null, ready: false, incoming: 0, error: null }
    void connectControl(control)
  }

  function hasControlIdentity(identity) {
    return control?.identity.hub === identity.hub && control.identity.token === identity.token
  }

  function enable(identity) {
    if (closed) throw relayError('relay_closed')
    if (hasControlIdentity(identity)) return
    if (control) for (const release of views) release()
    startControl(identity, false)
  }

  function setPortalAccess(identity, enabled) {
    if (!hasControlIdentity(identity)) {
      if (enabled) throw relayError('relay_not_ready', 409)
      if (control?.portalAccess) disable()
      return
    }
    if (control.portalAccess !== enabled) startControl(identity, enabled)
  }

  async function open(identity, deviceId, requestLease, closeLease, renewLease) {
    if (closed) throw relayError('relay_closed')
    let peer = pairing?.peer(deviceId)
    if (pairing && !peer && !pairing.trust) throw relayError('device_not_paired', 403)
    if (views.size >= MAX_VIEWS) {
      const idle = [...views].find(view => view.isIdle())
      if (!idle) throw relayError('relay_view_limit', 429)
      await idle()
      if (closed) throw relayError('relay_closed')
      if (views.size >= MAX_VIEWS) throw relayError('relay_view_limit', 429)
    }
    const controller = new AbortController()
    setMaxListeners(MAX_CONNECTIONS + 2, controller.signal)
    const sockets = new Set()
    let lease, mux, timer, idleTimer, renewTimer, expiresAt, renewAt, renewing = false, destroyed = false
    function scheduleExpiry(expires) {
      expiresAt = expires
      const remaining = expiresAt - Date.now()
      clearTimeout(timer)
      timer = setTimeout(release, Math.min(MAX_LEASE_MS, Math.max(0, remaining)))
      timer.unref()
      // Leave room for a slow Hub request or a transient outage before the hard deadline.
      renewAt = expiresAt - Math.min(5 * 60_000, remaining / 3)
      scheduleRenewal()
    }
    function scheduleRenewal() {
      if (destroyed || renewing || renewTimer || !sockets.size || !pairing || !lease?.renewable || !renewLease) return
      renewTimer = setTimeout(renew, Math.max(0, renewAt - Date.now()))
      renewTimer.unref()
    }
    async function renew() {
      renewTimer = null
      if (destroyed || !sockets.size || Date.now() >= expiresAt) return
      renewing = true
      try {
        if (pairing.peer(deviceId)?.fingerprint !== peer.fingerprint) return release()
        const next = await renewLease({ lease_id: lease.lease_id, expires_at: expiresAt })
        if (destroyed) return
        if (Date.now() >= expiresAt || next?.lease_id !== lease.lease_id || !validExpiry(next.expires_at) || next.expires_at <= expiresAt) return release()
        scheduleExpiry(next.expires_at)
        log('view.renewed', { leaseId: lease.lease_id })
      } catch (error) {
        if (destroyed) return
        log('view.renew_failed', { leaseId: lease.lease_id, reason: failureReason(error) })
        if ([401, 403, 404].includes(error.status) || error.message === 'lease_changed') return release()
        renewAt = Date.now() + Math.min(10_000, Math.max(100, (expiresAt - Date.now()) / 3))
      } finally {
        renewing = false
        scheduleRenewal()
      }
    }
    function idleCheck() {
      if (destroyed || !lease || sockets.size) return
      clearTimeout(idleTimer)
      idleTimer = setTimeout(release, IDLE_VIEW_MS)
      idleTimer.unref?.()
    }
    function acceptBrowser(source) {
      source.on('error', () => {})
      if (!lease || controller.signal.aborted || Date.now() >= expiresAt || sockets.size >= MAX_CONNECTIONS) {
        source.destroy()
        return
      }
      sockets.add(source)
      scheduleRenewal()
      clearTimeout(idleTimer)
      source.setNoDelay(true)
      const session = new AbortController()
      const abort = () => session.abort()
      controller.signal.addEventListener('abort', abort, { once: true })
      source.once('close', () => {
        sockets.delete(source)
        idleCheck()
        controller.signal.removeEventListener('abort', abort)
        abort()
      })
      void (async () => {
        let raw, secured
        try {
          if (mux) secured = await mux.open(session.signal)
          else {
            raw = await connectRelayStream(identity.hub, { type: 'viewer', token: identity.token, lease_id: lease.lease_id }, session.signal)
            secured = await relayClientTls(raw, lease.fingerprint)
          }
          if (session.signal.aborted) throw relayError('relay_closed')
          secured.once('close', () => source.destroy())
          secured.pipe(source)
          source.pipe(secured)
        } catch {
          raw?.destroy()
          secured?.destroy()
          if (!source.destroyed) source.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
        }
      })()
    }
    const server4 = createServer({ pauseOnConnect: true }, acceptBrowser)
    const server6 = createServer({ pauseOnConnect: true }, acceptBrowser)
    async function listen(server, host, port) {
      await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen({ host, port, exclusive: true, ipv6Only: host === '::1' }, () => {
          server.off('error', reject)
          server.on('error', () => release())
          server.unref()
          if (destroyed) { server.close(); reject(relayError('relay_closed')) }
          else resolve()
        })
      })
    }
    function release() {
      if (destroyed) return
      destroyed = true
      views.delete(release)
      clearTimeout(timer)
      clearTimeout(renewTimer)
      clearTimeout(idleTimer)
      controller.abort()
      mux?.close()
      for (const listener of [server4, server6]) if (listener.listening) listener.close()
      for (const socket of sockets) socket.destroy()
      return lease ? closeLease({ lease_id: lease.lease_id }).catch(() => {}) : undefined
    }
    release.deviceId = deviceId
    release.isIdle = () => Boolean(lease) && sockets.size === 0
    views.add(release)
    try {
      await listen(server4, BIND_HOST, 0)
      const { port } = server4.address()
      try { await listen(server6, '::1', port) }
      catch (err) { if (!['EAFNOSUPPORT', 'EADDRNOTAVAIL'].includes(err?.code)) throw err }
      // Cookies do not distinguish ports. A new localhost hostname prevents
      // unrelated local services and other relay windows sharing browser cookies.
      const authority = randomBytes(16).toString('hex') + '.dsh-relay.localhost:' + port
      const grant = randomBytes(32)
      const hash = createHash('sha256').update(grant).digest('base64url')
      const certificate = pairing && await pairing.certificate(identity)
      const info = await requestLease({ device_id: deviceId, authority, grant_hash: hash, ...(pairing && { paired: true }) })
      if ((closed || destroyed) && typeof info?.lease_id === 'string' && ID.test(info.lease_id)) {
        void closeLease({ lease_id: info.lease_id }).catch(() => {})
        throw relayError('relay_closed')
      }
      if (typeof info?.lease_id !== 'string' || !ID.test(info.lease_id) ||
          typeof info.fingerprint !== 'string' || !FINGERPRINT.test(info.fingerprint) || !validExpiry(info.expires_at)) {
        throw relayError('invalid_hub_response')
      }
      lease = { ...info, authority, grant_hash: hash }
      if (pairing && (info.paired !== true || info.mux !== true || !/^[a-zA-Z0-9_-]{32}$/.test(info.lease_id))) {
        throw relayError('paired_plugin_required', 409)
      }
      if (pairing && info.account_fingerprint) peer = pairing.trust(identity, deviceId, info.account_fingerprint)
      if (pairing && !peer) throw relayError('device_not_paired', 403)
      if (pairing && info.endpoint_proof !== undefined) {
        const endpoint = verifiedEndpoint(info.endpoint_proof, identity, peer, lease)
        const updated = pairing.updateEndpoint(identity, peer, endpoint, info.endpoint_proof.revision)
        if (updated.endpoint !== peer.endpoint) log('endpoint.updated', { leaseId: lease.lease_id })
        peer = updated
      }
      if (lease.mux === true) mux = createMuxClient(async signal => {
        const relay = (pathSignal = signal) => connectRelayStream(identity.hub, { type: 'viewer', token: identity.token, lease_id: lease.lease_id, mux: true }, pathSignal)
        if (pairing) {
          const history = routeHistory(peer)
          return dialPaired({ peer, certificate, lease, relay, signal, history, log,
            vpn: pairing.vpn?.(identity, peer),
            stcp: info.stcp && (s => connectStcp(info.stcp, s)),
            onRoute(route, socket) {
              history.connectionId = connectionId(lease.lease_id)
              const carrier = { route }
              release.carrier = carrier
              socket.once('close', () => {
                log('route.closed', { leaseId: lease.lease_id, route })
                if (release.carrier === carrier) release.carrier = null
              })
            },
          })
        }
        return relayClientTls(await relay(), lease.fingerprint)
      })
      scheduleExpiry(lease.expires_at)
      if (pairing) await mux.ready()
      controller.signal.throwIfAborted()
      idleCheck()
      return { entry_url: 'http://' + authority + LOCAL_ENTRY + '#' + grant.toString('base64url') }
    } catch (err) {
      log('view.failed', { leaseId: lease?.lease_id, reason: failureReason(err) })
      release()
      throw err
    }
  }

  return {
    enable, setPortalAccess, open,
    closeViews(deviceId) { for (const release of views) if (release.deviceId === deviceId) release() },
    signOut() { disable(); for (const release of views) release() },
    route: deviceId => [...views].findLast(view => view.deviceId === deviceId && view.carrier)?.carrier.route,
    diagnostics(deviceId) {
      const state = histories.get(deviceId)
      if (!state?.lastRoute) return undefined
      return { last_route: state.lastRoute, elapsed_ms: state.elapsed, fallback_reason: state.reason,
        connection_id: state.connectionId }
    },
    reset() {
      for (const release of views) release()
      if (control) startControl(control.identity, control.portalAccess)
    },
    enabled: () => control !== null,
    portalAccessEnabled: () => control?.portalAccess === true,
    ready: () => control?.ready === true,
    error: () => control?.error || null,
    close() {
      closed = true
      disable()
      for (const release of views) release()
    },
  }
}
