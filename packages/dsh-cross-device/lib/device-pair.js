// Pairing cards are exchanged directly by the owners. Only the public certificate
// fingerprint and optional FRP address leave the device.
import { createHash, randomUUID, verify, X509Certificate } from 'node:crypto'
import { mkdir, link, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { generateRelayPem, relayCertificate, relayError } from './relay-transport.js'

const PREFIX = 'dsh-bridge-pair-v1.'
export const DEFAULT_FRP_LOCAL_PORT = 51988

export function frpEndpoint(value) {
  if (value === '') return ''
  if (typeof value !== 'string' || value.length > 260 ||
      !/^(?:[a-zA-Z0-9.-]+|\[[0-9a-fA-F:]+\]):[1-9]\d{0,4}$/.test(value)) throw relayError('invalid_frp_endpoint', 400)
  try {
    const url = new URL('tcp://' + value)
    if (url.hostname && url.port && Number(url.port) <= 65535) return url.host.toLowerCase()
  } catch {}
  throw relayError('invalid_frp_endpoint', 400)
}

export async function loadDeviceCertificate(directory, hub, id) {
  const file = join(directory, 'web-cert-' + createHash('sha256').update(JSON.stringify([hub, id])).digest('hex') + '.json')
  const read = async () => relayCertificate(JSON.parse(await readFile(file, 'utf8')))
  try { return await read() } catch (err) { if (err.code !== 'ENOENT') throw err }
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const pem = await generateRelayPem()
  const tmp = file + '.' + randomUUID()
  try {
    await writeFile(tmp, JSON.stringify(pem), { flag: 'wx', mode: 0o600 })
    // Publish only a complete keypair. Two DSH processes must agree on the winner.
    try { await link(tmp, file) } catch (err) { if (err.code !== 'EEXIST') throw err }
    return await read()
  } finally { await rm(tmp, { force: true }) }
}

export function pairingCard(identity, certificate) {
  const contents = [identity.hub_url, identity.device_id, certificate.fingerprint, identity.frp_endpoint || '']
  return PREFIX + Buffer.from(JSON.stringify(contents)).toString('base64url')
}

export function readPairingCard(card, hub, peerId) {
  if (typeof card !== 'string' || card.length > 4096 || !card.startsWith(PREFIX)) throw relayError('invalid_pairing_card', 400)
  const encoded = card.slice(PREFIX.length)
  if (!/^[a-zA-Z0-9_-]+$/.test(encoded)) throw relayError('invalid_pairing_card', 400)
  let fields
  try { fields = JSON.parse(Buffer.from(encoded, 'base64url').toString()) } catch {}
  if (!Array.isArray(fields) || fields.length !== 4 || fields[0] !== hub || fields[1] !== peerId ||
      typeof fields[2] !== 'string' || !/^[0-9a-f]{64}$/.test(fields[2])) throw relayError('invalid_pairing_card', 400)
  return { device_id: peerId, fingerprint: fields[2], endpoint: frpEndpoint(fields[3]) }
}


// The viewer supplies a fresh grant hash on every open, even with an untrusted Hub.
function endpointStatement(hub, target, viewer, lease, endpoint, revision) {
  return Buffer.from(JSON.stringify(['bridge-endpoint/1', hub, target, viewer, lease.lease_id, lease.grant_hash, lease.expires_at, endpoint, revision]))
}

export function signEndpoint(certificate, identity, frame, endpoint, revision = 0) {
  return { endpoint, revision, cert: certificate.publicCert, signature: certificate.signEndpoint(
    endpointStatement(identity.hub, identity.deviceId, frame.viewer_id, frame, endpoint, revision)) }
}

export function verifiedEndpoint(proof, identity, peer, lease) {
  try {
    if (typeof proof.cert !== 'string' || proof.cert.length > 1600 ||
        typeof proof.signature !== 'string' || proof.signature.length > 512) throw Error()
    if (!Number.isSafeInteger(proof.revision) || proof.revision < 0) throw Error()
    const endpoint = frpEndpoint(proof.endpoint)
    const cert = new X509Certificate(Buffer.from(proof.cert, 'base64url'))
    if (createHash('sha256').update(cert.raw).digest('hex') !== peer.fingerprint ||
        Date.now() >= Date.parse(cert.validTo) || Date.now() < Date.parse(cert.validFrom) - 300000 ||
        !verify('sha256', endpointStatement(identity.hub, peer.device_id, identity.deviceId, lease, endpoint, proof.revision),
          cert.publicKey, Buffer.from(proof.signature, 'base64url'))) throw Error()
    return endpoint
  } catch { throw relayError('invalid_endpoint_proof', 403) }
}

export function mergeEndpoint(peer, endpoint, revision) {
  if (peer.endpoint_revision > revision) return peer
  if (peer.endpoint_revision === revision) {
    if (peer.endpoint !== endpoint) throw relayError('invalid_endpoint_proof', 403)
    return peer
  }
  return { ...peer, endpoint, endpoint_revision: revision }
}
