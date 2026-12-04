// Only the physical DSH owner invokes this helper. Never include subprocess output in an HTTP error.
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { vpnProfiles } from './vpn.js'

const installer = fileURLToPath(new URL('./vpn-tools/install-profile.py', import.meta.url))
const failures = {
  invalid_vpn_profile: 400, invalid_vpn_credentials: 400, invalid_vpn_targets: 400, invalid_vpn_proposals: 400,
  vpn_profile_conflict: 409, vpn_profile_busy: 409, vpn_profile_missing: 404, vpn_profile_path: 400,
  vpn_apply_failed: 502, vpn_restore_failed: 502, vpn_guest_unavailable: 503, vpn_profile_permissions: 403,
  vpn_lima_required: 503,
}
function error(code) { return Object.assign(Error(code), { status: failures[code] || 502 }) }

function invoke(directory, operation, id, label, input) {
  return new Promise((resolve, reject) => {
    const child = spawn('/usr/bin/python3', [installer, '--state-dir', directory, '--operation', operation, '--', id, label],
      { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, PATH: (process.env.PATH || '') + ':/opt/homebrew/bin:/usr/local/bin' } })
    let stdout = '', stderr = ''
    child.stdout.on('data', chunk => { stdout = (stdout + chunk).slice(-65536) })
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4096) })
    child.stdin.on('error', () => {})
    child.on('error', () => reject(error('vpn_guest_unavailable')))
    child.on('close', code => {
      if (code !== 0) {
        const last = stderr.trim().split('\n').pop()
        return reject(error(Object.hasOwn(failures, last) ? last : 'vpn_guest_unavailable'))
      }
      if (operation !== 'detail') return resolve({ ok: true })
      try { resolve(JSON.parse(stdout)) } catch { reject(error('vpn_guest_unavailable')) }
    })
    child.stdin.end(JSON.stringify(input))
  })
}

export async function manageVpnProfile(directory, body, saving, run = invoke) {
  const { id, label, revision, gateway, username, password, psk, ike_proposals, esp_proposals, targets } = body
  if (!saving && id === '') {
    return { id: 'vpn-' + randomBytes(5).toString('hex'), label: '', revision: '', gateway: '', username: '',
      ike_proposals: 'default', esp_proposals: 'default', targets: {} }
  }
  if (typeof id !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/.test(id)) throw error('invalid_vpn_profile')
  if (!saving) {
    const profile = vpnProfiles(directory).find(p => p.id === id)
    if (!profile) throw error('vpn_profile_missing')
    const details = await run(directory, 'detail', id, profile.label, {})
    return { id, label: details.label, revision: details.revision, gateway: details.gateway, username: details.username,
      ike_proposals: details.ike_proposals, esp_proposals: details.esp_proposals, targets: details.targets }
  }
  if (typeof label !== 'string' || !label.trim() || label.length > 80 || typeof revision !== 'string') throw error('invalid_vpn_profile')
  return run(directory, revision ? 'update' : 'create', id, label.trim(),
    { revision, gateway, username, password, psk, ike_proposals, esp_proposals, targets })
}
