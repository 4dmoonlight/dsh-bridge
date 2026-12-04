// Both ends dial the deployment's frps. Only the visitor's loopback listener accepts local connections.
import { spawn, execFile } from 'node:child_process'
import { once } from 'node:events'
import { access, chmod, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { constants, createReadStream } from 'node:fs'
import { createHash, X509Certificate } from 'node:crypto'
import { createServer, connect } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { executable } from './frp-client.js'

const version = '0.72.0'
const darwin = {
  arm64: '6e8576c5b6b9914a86850f6ff4fb81c5a09e706f91f70f64d5f398558bdc9db8',
  x64: '60439dc6bf794c4182a1a4cac147d642f839d55201607208979eb23aecd09be9',
}
let installing
async function installBinary() {
  const arch = process.arch
  if (process.platform !== 'darwin' || !darwin[arch]) return 'frpc'
  const directory = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'frpc', version, 'darwin-' + arch)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const binary = join(directory, 'frpc')
  try { await access(binary, constants.X_OK); return binary } catch {}
  const stage = await mkdtemp(join(directory, '.install-'))
  try {
    const name = 'frp_' + version + '_darwin_' + (arch === 'x64' ? 'amd64' : arch)
    const path = join(stage, 'release.tgz')
    await promisify(execFile)('/usr/bin/curl', ['--proto', '=https', '--proto-redir', '=https', '-fsSL', '--max-time', '90',
      '--max-filesize', '67108864', '-o', path, 'https://github.com/fatedier/frp/releases/download/v' + version + '/' + name + '.tar.gz'])
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(path)) hash.update(chunk)
    if (hash.digest('hex') !== darwin[arch]) throw Error('frpc_checksum_failed')
    await promisify(execFile)('/usr/bin/tar', ['-xzf', path, '-C', stage, name + '/frpc'])
    await chmod(join(stage, name, 'frpc'), 0o700)
    await rename(join(stage, name, 'frpc'), binary)
    return binary
  } finally { await rm(stage, { recursive: true, force: true }) }
}

async function binaryPath() {
  if (process.env.DSH_BRIDGE_FRPC_BIN || process.platform !== 'darwin') return executable()
  installing ??= installBinary().finally(() => { installing = null })
  return installing
}

async function start(profile, port, visitor, signal, onExit) {
  signal.throwIfAborted()
  if (!profile || typeof profile.server !== 'string' || !/^[a-zA-Z0-9.-]{1,253}$/.test(profile.server) ||
      !Number.isInteger(profile.port) || profile.port < 1 || profile.port > 65535 ||
      !/^[a-zA-Z0-9_-]{1,200}$/.test(profile.user || '') || visitor && !/^[a-zA-Z0-9_-]{1,200}$/.test(profile.target || '') ||
      !/^[a-zA-Z0-9_-]{43}$/.test(profile.secret || '') || !/^[a-zA-Z0-9_-]{43}$/.test(profile.ticket || '') ||
      typeof profile.ca !== 'string' || profile.ca.length > 16384) throw Error('invalid_stcp_profile')
  const certificate = new X509Certificate(profile.ca).toString()
  const binary = await binaryPath()
  signal.throwIfAborted()
  const stage = await mkdtemp(join(tmpdir(), 'dsh-stcp-'))
  let child
  const stop = () => child?.kill()
  try {
    const ca = join(stage, 'ca.pem')
    const config = join(stage, 'frpc.json')
    const options = {
      user: profile.user, serverAddr: profile.server, serverPort: profile.port, loginFailExit: false,
      metadatas: { ticket: profile.ticket }, transport: { tls: { enable: true, trustedCaFile: ca, serverName: profile.server } },
      ...(visitor ? { visitors: [{ type: 'stcp', name: 'view', serverUser: profile.target, serverName: 'bridge',
        secretKey: profile.secret, bindAddr: '127.0.0.1', bindPort: port }] }
      : { proxies: [{ type: 'stcp', name: 'bridge', allowUsers: ['*'], secretKey: profile.secret, localIP: '127.0.0.1', localPort: port }] }),
    }
    await writeFile(ca, certificate, { mode: 0o600 })
    await writeFile(config, JSON.stringify(options), { mode: 0o600 })
    signal.throwIfAborted()
    child = spawn(binary, ['-c', config], { stdio: 'ignore' })
    signal.addEventListener('abort', stop, { once: true })
    process.once('exit', stop)
    child.once('close', () => {
      signal.removeEventListener('abort', stop)
      process.off('exit', stop)
      void rm(stage, { recursive: true, force: true }).catch(() => {})
      if (!signal.aborted) onExit?.()
    })
    await once(child, 'spawn')
    return stop
  } catch (err) {
    stop()
    await rm(stage, { recursive: true, force: true })
    throw err
  }
}

export function startStcpHost(profile, port, signal, onError) {
  // frpc reconnects on network loss. Restart it if provisioning fails or the process exits.
  let timer, backoff = 1000
  function retry() {
    if (signal.aborted || timer) return
    onError()
    timer = setTimeout(run, backoff)
    timer.unref()
    backoff = Math.min(60000, backoff * 2)
  }
  function run() {
    timer = null
    if (!signal.aborted) void start(profile, port, false, signal, retry).catch(retry)
  }
  signal.addEventListener('abort', () => clearTimeout(timer), { once: true })
  run()
}

export async function connectStcp(profile, signal) {
  const reserve = createServer()
  reserve.listen(0, '127.0.0.1')
  await once(reserve, 'listening')
  const { port } = reserve.address()
  await new Promise(resolve => reserve.close(resolve))
  const stop = await start(profile, port, true, signal)
  try {
    for (let attempt = 0; attempt < 75; attempt++) {
      signal.throwIfAborted()
      const socket = connect({ host: '127.0.0.1', port, signal })
      socket.on('error', () => {})
      try {
        await once(socket, 'connect', { signal })
        socket.once('close', stop)
        return socket
      } catch (err) {
        socket.destroy()
        if (err.code !== 'ECONNREFUSED') throw err
        await delay(40, undefined, { signal })
      }
    }
    throw Error('frp_timeout')
  } catch (err) { stop(); throw err }
}
