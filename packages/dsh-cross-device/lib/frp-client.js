// Optional outbound client for Macs provisioned by install-mobile-frps.sh.
import { spawn } from 'node:child_process'
import { access, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { constants } from 'node:fs'
import { once } from 'node:events'
import { createHash } from 'node:crypto'
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { relayError } from './relay-transport.js'

export async function executable() {
  if (process.env.DSH_BRIDGE_FRPC_BIN) {
    if (!isAbsolute(process.env.DSH_BRIDGE_FRPC_BIN)) throw relayError('frp_client_unavailable')
    return process.env.DSH_BRIDGE_FRPC_BIN
  }
  // Prefer the verified binary the mobile plugin already installed. Operators
  // with independent installs can supply an absolute path or put frpc on PATH.
  const cache = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'frpc')
  const versions = (await readdir(cache).catch(() => [])).filter(v => /^\d+\.\d+\.\d+$/.test(v))
  versions.sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))
  for (const v of versions) {
    const file = join(cache, v, process.platform + '-' + process.arch, 'frpc')
    try { await access(file, constants.X_OK); return file } catch {}
  }
  return 'frpc'
}

export async function startLocalFrpc({ endpoint, port, deviceId, signal, onError }) {
  if (!endpoint || process.env.DSH_BRIDGE_FRPC_MODE === 'external') return
  const dir = join(homedir(), '.config', 'dsh-bridge-frp')
  let template
  try { template = await readFile(join(dir, 'frpc.toml'), 'utf8') }
  catch (err) { if (err.code === 'ENOENT') return; throw err }
  const address = new URL('tcp://' + endpoint)
  const host = address.hostname.replace(/^\[|\]$/g, '')
  // Never send an existing credential to a server named only by a pairing card.
  // Reuse solely the local stock Bridge profile for its own configured DNS name.
  const server = /^serverAddr\s*=\s*"([^"]+)"\s*$/m.exec(template)?.[1]
  if (server?.toLowerCase() !== host.toLowerCase()) return
  const serverPort = Number(/^serverPort\s*=\s*(\d+)\s*$/m.exec(template)?.[1])
  if (!Number.isInteger(serverPort) || serverPort < 1 || serverPort > 65535) throw relayError('frp_client_unavailable')
  if (Number(/^remotePort\s*=\s*(\d+)\s*$/m.exec(template)?.[1]) === Number(address.port)) throw relayError('frp_mobile_port_in_use')
  const token = join(dir, 'token')
  const cert = join(dir, 'frps.crt')
  await Promise.all([access(token, constants.R_OK), access(cert, constants.R_OK)])
  const binary = await executable()
  const name = 'dsh-bridge-' + createHash('sha256').update(deviceId).digest('hex').slice(0, 20)
  const config = {
    serverAddr: server, serverPort, loginFailExit: false,
    auth: { method: 'token', tokenSource: { type: 'file', file: { path: token } } },
    transport: { tls: { enable: true, serverName: 'dsh-mobile-frps', trustedCaFile: cert } },
    proxies: [{ name, type: 'tcp', localIP: '127.0.0.1', localPort: port, remotePort: Number(address.port) }],
  }
  signal.throwIfAborted()
  const stage = await mkdtemp(join(tmpdir(), 'dsh-bridge-frpc-'))
  let child
  try {
    const file = join(stage, 'frpc.json')
    await writeFile(file, JSON.stringify(config), { mode: 0o600, flag: 'wx' })
    signal.throwIfAborted()
    child = spawn(binary, ['-c', file], { stdio: 'ignore' })
    const stop = () => { child.kill() }
    signal.addEventListener('abort', stop, { once: true })
    process.once('exit', stop)
    child.once('close', () => {
      signal.removeEventListener('abort', stop)
      process.off('exit', stop)
      void rm(stage, { recursive: true, force: true }).catch(() => {})
      if (!signal.aborted) onError()
    })
    await once(child, 'spawn')
  } catch (err) {
    child?.kill()
    await rm(stage, { recursive: true, force: true })
    throw err
  }
}
