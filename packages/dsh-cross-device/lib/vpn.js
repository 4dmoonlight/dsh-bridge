// Profiles and their Unix sockets exist only on the viewing Mac.
import { connect } from 'node:net'
import { once } from 'node:events'
import { readFileSync, readdirSync } from 'node:fs'
import { HELLO_SIZE, localVpnAddress, offerFrame, readBytes } from './lan-offer.js'
import { networkInterfaces } from 'node:os'
import { join } from 'node:path'

const profileId = /^[a-z][a-z0-9-]{0,31}$/

export function vpnProfiles(stateDirectory) {
  const root = join(stateDirectory, 'vpn')
  let dirs
  try { dirs = readdirSync(root, { withFileTypes: true }) } catch { return [] }
  const profiles = []
  for (const dir of dirs) {
    if (!dir.isDirectory() || !profileId.test(dir.name)) continue
    try {
      const directory = join(root, dir.name)
      const { label } = JSON.parse(readFileSync(join(directory, 'profile.json'), 'utf8'))
      if (typeof label === 'string' && label.trim() && label.length <= 80) profiles.push({ id: dir.name, label, directory })
    } catch { /* An unfinished local profile does not belong in the selector. */ }
  }
  return profiles.sort((a, b) => a.label.localeCompare(b.label))
}

export function vpnDialer(profile, peer) {
  if (!profile || !/^[a-f0-9]{64}$/.test(peer.fingerprint)) return
  return async (signal, negotiate) => {
    signal.throwIfAborted()
    // Keep the Unix path short enough for macOS. TLS still checks the full pin.
    const path = join(profile.directory, peer.fingerprint.slice(0, 24) + '.sock')
    const socket = connect({ path, signal })
    socket.on('error', () => {})
    try {
      await once(socket, 'connect', { signal })
      const hello = await readBytes(socket, HELLO_SIZE)
      if (hello.toString('ascii', 0, 4) !== 'DLN2') throw Error('vpn_guest_upgrade_required')
      const offer = await negotiate(hello)
      socket.write(offerFrame(offer))
      if ((await readBytes(socket, 1))[0] !== 1) throw Error('vpn_unavailable')
      return socket
    }
    catch (error) { socket.destroy(); throw error }
  }
}

// Preserve an administrator's interface restriction when upgrading a 0.2.1 host.
// Only the interface matters. Listening ports are always allocated per offer.
export function vpnAddressFor(directory, address, interfaces = networkInterfaces) {
  let config
  try { config = JSON.parse(readFileSync(join(directory, 'vpn-lan.json'), 'utf8')) }
  catch (err) { if (err.code === 'ENOENT') return localVpnAddress(address, interfaces); throw Error('invalid_vpn_lan') }
  if (typeof config?.interface !== 'string' || !config.interface) throw Error('invalid_vpn_lan')
  return localVpnAddress(address, () => ({ selected: interfaces()[config.interface] || [] }))
}
