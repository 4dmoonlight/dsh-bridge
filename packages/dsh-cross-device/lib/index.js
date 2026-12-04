/**
 * 服务端半:心跳、会话扫描、增量推送、重试队列、配置读写、给客户端半的代理路由。
 *
 * 设计原则:
 * - 网络请求全部异步,失败进重试队列;区分「暂时性错误(重试)」与「永久性错误(丢弃)」
 * - 水位随 hub 地址隔离:换 hub 后重新全量推送,否则新库永远是空的
 * - 按文件 mtime 增量扫描:未变化的会话不再解压解析,避免每轮全量阻塞事件循环
 * - 卸载时清理定时器、路由和退避等待,不留残留
 */

import { mkdirSync, readFileSync, writeFileSync, renameSync, rmSync, watch } from 'node:fs'
import { join } from 'node:path'
import { homedir, hostname } from 'node:os'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { scanAllSessions, sessionFileEntries, sessionFileEntry, parseSessionFile, SESSIONS_ROOT } from './scan.js'
import { createHubClient } from './hub-client.js'
import { stateReader } from './state-reader.js'
import { connectionLog } from './connection-log.js'
import { registerWebAccess } from './web-access.js'

export const name = 'dsh-cross-device'
export const inject = ['webServer', 'connection']

const STATE_DIR = join(homedir(), '.dsh', 'cross-device')
const CONFIG_FILE = join(STATE_DIR, 'config.json')
const STATE_FILE = join(STATE_DIR, 'state.json')

const HEARTBEAT_MS = 25000
const SCAN_MS = 15000
const MAX_TRIES = 3
const PERMANENT_STATUS = new Set([400, 401, 403, 404, 413, 422])

function ensureDir() {
  mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 })
}

function readJson(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

function writeJson(file, value) {
  ensureDir()
  const tmp = file + '.' + randomUUID() + '.tmp'
  try {
    writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600, flag: 'wx' })
    renameSync(tmp, file)
  } finally {
    rmSync(tmp, { force: true })
  }
}

function loadConfig() {
  const cfg = readJson(CONFIG_FILE, null)
  if (cfg && cfg.device_id) {
    // 兼容改名前的配置:project 从 dsh-relay-sync 改名为 dsh-bridge 时,
    // 配置键从 relay_url/relay_token 变成 hub_url/hub_token。老配置直接迁移,
    // 用户不用重新配对。
    let migrated = false
    if (!cfg.hub_url && cfg.relay_url) { cfg.hub_url = cfg.relay_url; migrated = true }
    if (!cfg.hub_token && cfg.relay_token) { cfg.hub_token = cfg.relay_token; migrated = true }
    if (migrated) {
      delete cfg.relay_url
      delete cfg.relay_token
      writeJson(CONFIG_FILE, cfg)
    }
    return cfg
  }
  const fresh = {
    hub_url: '',
    hub_token: '',
    device_id: randomUUID(),
    device_name: hostname(),
    enabled: false,
  }
  writeJson(CONFIG_FILE, fresh)
  return fresh
}

function loadState() {
  const s = readJson(STATE_FILE, null) || {}
  if (!s.sessions || typeof s.sessions !== 'object') s.sessions = {}
  if (!s.files || typeof s.files !== 'object') s.files = {}
  // 同一个改名兼容:老状态里的 relay_url 就是现在的 hub_url。
  // 少了这行会让水位被判定为"换了中继",触发一次全量重推。
  if (!s.hub_url && s.relay_url) {
    s.hub_url = s.relay_url
    delete s.relay_url
  }
  return s
}

export function apply(ctx) {
  ensureDir()
  let config = loadConfig()
  const state = loadState()

  const client = createHubClient({ getConfig: () => config })
  const readSidebar = stateReader(connectionLog(STATE_DIR), 'sidebar')

  let stopped = false
  let queued = []
  // 永久失败的版本在本进程内跳过，文件更新或重新加载后可重试。
  const rejectedFiles = new WeakSet()
  let watcher
  const changedFiles = new Set()
  let needsScan = true
  let lastScan = 0
  let lastMetadataCheck = Date.now()
  let dirty = false
  function persist() {
    if (!dirty) return
    try {
      writeJson(STATE_FILE, state)
      dirty = false
    } catch (err) {
      needsScan = true
      ctx.logger?.warn?.('cross-device: cannot save sync progress: ' + err.message)
    }
  }
  function watchSessions() {
    if (watcher) return
    try {
      watcher = watch(SESSIONS_ROOT, { recursive: true, persistent: false }, (_event, name) => {
        const parts = typeof name === 'string' ? name.split('/') : []
        if (parts.length < 3 || parts.includes('..')) needsScan = true
        else if (!needsScan && parts.length === 3 && parts[2] === 'session.v4.jsonl.zstd') {
          changedFiles.add(join(SESSIONS_ROOT, name))
        }
      })
      watcher.on('error', () => { watcher?.close(); watcher = undefined; needsScan = true })
    } catch { /* Without notifications the ordinary scan timer is the fallback. */ }
  }
  let draining = false
  let backoffTimer = null
  let backoff = 1000

  function configured() {
    return Boolean(config.enabled && config.hub_url && config.hub_token)
  }

  /** 同 key 只保留最新的文件版本,避免断网期间无限堆积。 */
  function enqueue(key, fileVersion, fn) {
    if (stopped) return
    queued = queued.filter((e) => e.key !== key)
    queued.push({ fn, tries: 0, key, fileVersion })
    if (queued.length > 200) {
      queued.shift()
      needsScan = true
    }
    void drain()
  }

  function scheduleRetry() {
    if (stopped || backoffTimer) return
    backoffTimer = setTimeout(() => {
      backoffTimer = null
      void drain()
    }, backoff)
    backoff = Math.min(backoff * 2, 60000)
  }

  async function drain() {
    if (draining || stopped) return
    draining = true
    try {
      while (queued.length && !stopped) {
        const entry = queued[0]
        try {
          await entry.fn()
          queued = queued.filter((e) => e !== entry)
          backoff = 1000
        } catch (err) {
          entry.tries += 1
          const status = err && err.status
          const permanent = PERMANENT_STATUS.has(status)
          ctx.logger?.warn?.('cross-device: hub call failed ' + (status || '') + ' try ' + entry.tries + ': ' + (err && err.message))
          // 永久性错误或超过重试上限:丢弃这一条,避免队头永久阻塞后续同步
          if (permanent || entry.tries >= MAX_TRIES) {
            if (permanent) rejectedFiles.add(entry.fileVersion)
            else needsScan = true
            queued = queued.filter((e) => e !== entry)
            backoff = 1000
            continue
          }
          scheduleRetry()
          break
        }
      }
    } finally {
      draining = false
      persist()
    }
  }

  async function beat() {
    if (stopped || !configured()) return
    try {
      await client.heartbeat({
        device_id: config.device_id,
        device_name: config.device_name,
        platform: 'macos',
      })
    } catch {
      /* 心跳失败不重试,下一轮自然重来 */
    }
  }

  function syncHubScope() {
    if (state.hub_url === config.hub_url && state.device_id === config.device_id) return
    if (state.hub_url !== config.hub_url || state.device_id && state.device_id !== config.device_id) {
      state.sessions = {}
      state.files = {}
    }
    state.hub_url = config.hub_url
    state.device_id = config.device_id
    queued = []
    needsScan = dirty = true
    persist()
  }

  let scanning = false
  async function scanAndPush() {
    if (stopped || scanning || !configured()) return
    scanning = true
    try {
      syncHubScope()
      watchSessions()
      const now = Date.now()
      // Notifications coalesce bursts. A periodic inventory also covers missed filesystem events.
      const reconcile = now - lastMetadataCheck >= 3600_000
      const inventory = needsScan || !watcher || reconcile || now - lastScan >= 300_000
      if (!inventory && !changedFiles.size) return
      const entries = inventory ? sessionFileEntries() : [...changedFiles].map(sessionFileEntry).filter(Boolean)
      changedFiles.clear()
      needsScan = false
      if (inventory) lastScan = now
      const sessions = state.sessions
      const current = () => !stopped && configured() && sessions === state.sessions
      const metas = new Map()
      const pendingBySession = []
      const reset = new Set()
      for (const { file, mtime, ctime, size } of entries) {
        let version = state.files[file]
        let session = version && sessions[version.session_id]
        const unchanged = session && version.mtime === mtime && version.ctime === ctime && version.size === size
        const messagesHandled = unchanged && (version.lastSeq <= session.pushed || rejectedFiles.has(version) ||
          queued.some(entry => entry.fileVersion === version))
        if (!messagesHandled) {
          const parsed = parseSessionFile(file)
          if (!parsed) continue
          const prev = sessions[parsed.session_id]
          if (!unchanged || version.session_id !== parsed.session_id) {
            version = { mtime, ctime, size, session_id: parsed.session_id, lastSeq: parsed.messages.at(-1)?.seq ?? 0 }
            state.files[file] = version
            dirty = true
          }
          if (!prev || prev.title !== parsed.title || prev.updated_at !== parsed.updated_at) {
            sessions[parsed.session_id] = { pushed: prev?.pushed || 0, title: parsed.title, updated_at: parsed.updated_at }
            dirty = true
          }
          session = sessions[parsed.session_id]
          const pending = parsed.messages.filter(m => m.seq > session.pushed)
          if (pending.length) pendingBySession.push({ sid: parsed.session_id, pending, version })
        }
        if (!session.confirmed || reconcile) {
          metas.set(version.session_id, { session_id: version.session_id, title: session.title, updated_at: session.updated_at })
        }
      }

      if (metas.size) {
        const reply = await client.syncSessions({ device_id: config.device_id, sessions: [...metas.values()] })
        if (!current()) return
        if (!Array.isArray(reply?.accepted)) throw new Error('invalid_sync_response')
        // A restored Hub can have the same URL but lack a previously confirmed session.
        for (const id of reply.empty_message_sessions || []) {
          if (metas.has(id) && sessions[id].pushed > 0) {
            sessions[id] = { ...sessions[id], pushed: 0 }
            needsScan = dirty = true
            reset.add(id)
          }
        }
        if (reset.size) {
          queued = queued.filter(entry => !reset.has(entry.fileVersion.session_id))
          for (const version of Object.values(state.files)) {
            if (reset.has(version.session_id)) rejectedFiles.delete(version)
          }
        }
        const accepted = new Set(reply.accepted)
        for (const id of metas.keys()) {
          const confirmed = accepted.has(id)
          if (Boolean(sessions[id].confirmed) !== confirmed) {
            sessions[id].confirmed = confirmed
            dirty = true
          }
          if (!confirmed) needsScan = true
        }
      }
      if (!current()) return
      if (reconcile) lastMetadataCheck = now
      for (const { sid, pending, version } of pendingBySession) {
        if (reset.has(sid) || !sessions[sid].confirmed) continue
        const record = sessions[sid]
        enqueue('msg:' + sid, version, async () => {
          if (!current() || sessions[sid] !== record) return
          let result
          try {
            result = await client.pushMessages(sid, {
              device_id: config.device_id,
              messages: pending.map(({ msg_id, role, content, created_at }) => ({ msg_id, role, content, created_at })),
            })
          } catch (err) {
            if (current() && sessions[sid] === record && err.status === 404) {
              sessions[sid].confirmed = false
              sessions[sid].pushed = 0
              needsScan = dirty = true
              return
            }
            throw err
          }
          if (!current() || sessions[sid] !== record) return
          if (!Array.isArray(result?.inserted) || !Array.isArray(result.duplicates)) throw new Error('invalid_push_response')
          const acknowledged = new Set([...result.inserted.map(row => row.msg_id), ...result.duplicates])
          if (!pending.every(m => acknowledged.has(m.msg_id))) throw new Error('incomplete_push_response')
          sessions[sid].pushed = Math.max(sessions[sid].pushed, pending.at(-1).seq)
          dirty = true
        })
      }
    } catch (err) {
      needsScan = true
      ctx.logger?.warn?.('cross-device: sync failed: ' + err.message)
    } finally {
      scanning = false
      persist()
    }
  }
  /* ── 给客户端半用的本机路由 ───────────────────────────────────────────── */

  function json(res, status, body) {
    const payload = Buffer.from(JSON.stringify(body), 'utf8')
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': String(payload.length),
      'cache-control': 'no-store',
    })
    res.end(payload)
  }

  /** Exact plugin routes bypass the /api prefix; apply native DSH admission here. */
  function guard(req, res, { requireHeader = false } = {}) {
    const admission = ctx.connection.admit(req)
    if (admission.rejection || admission.peer?.principal?.kind !== 'owner') {
      const status = admission.rejection === 401 ? 401 : 403
      json(res, status, { error: { code: status === 401 ? 'unauthorized' : 'forbidden' } })
      return false
    }
    if ((requireHeader || (req.method !== 'GET' && req.method !== 'HEAD')) && req.headers['x-cross-device'] !== '1') {
      json(res, 403, { error: { code: 'csrf_header_required' } })
      return false
    }
    return true
  }

  async function readBody(req) {
    const chunks = []
    let size = 0
    for await (const c of req) {
      size += c.length
      if (size > 1024 * 1024) throw new Error('payload_too_large')
      chunks.push(c)
    }
    if (!size) return {}
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  }

  const disposers = []

  disposers.push(
    ctx.webServer.register({
      kind: 'exact',
      path: '/api/cross-device/config',
      handler: async (req, res) => {
        if (!guard(req, res)) return
        if (req.method === 'GET') {
          json(res, 200, {
            hub_url: config.hub_url,
            device_id: config.device_id,
            device_name: config.device_name,
            enabled: config.enabled,
            token_configured: Boolean(config.hub_token),
          })
          return
        }
        if (req.method === 'POST') {
          try {
            const body = await readBody(req)
            const nextHub = typeof body.hub_url === 'string' ? body.hub_url.trim() : config.hub_url
            if (nextHub && !/^https?:\/\//.test(nextHub)) {
              json(res, 400, { error: { code: 'invalid_hub_url' } })
              return
            }
            if (nextHub && nextHub !== config.hub_url && !body.hub_token) {
              json(res, 400, { error: { code: 'token_required_on_hub_change' } })
              return
            }
            if (typeof body.hub_url === 'string') config.hub_url = nextHub
            if (typeof body.hub_token === 'string' && body.hub_token) config.hub_token = body.hub_token.trim()
            if (typeof body.device_name === 'string' && body.device_name) config.device_name = body.device_name.trim()
            if (typeof body.enabled === 'boolean') config.enabled = body.enabled
            writeJson(CONFIG_FILE, config)
            syncHubScope()
            needsScan = true
            if (configured()) void beat()
            else { watcher?.close(); watcher = undefined; queued = [] }
            json(res, 200, { ok: true, enabled: config.enabled })
          } catch (err) {
            json(res, 400, { error: { code: 'invalid_body', message: String(err && err.message) } })
          }
          return
        }
        json(res, 405, { error: { code: 'method_not_allowed' } })
      },
    }),
  )

  // 已配置的设备:申请配对码给另一台用
  disposers.push(
    ctx.webServer.register({
      kind: 'exact',
      path: '/api/cross-device/pairing/code',
      handler: async (req, res) => {
        if (!guard(req, res)) return
        if (req.method !== 'POST') {
          json(res, 405, { error: { code: 'method_not_allowed' } })
          return
        }
        if (!configured()) {
          json(res, 400, { error: { code: 'not_configured' } })
          return
        }
        try {
          const out = await client.request('POST', '/api/v1/pairing/code', {})
          json(res, 200, out)
        } catch (err) {
          json(res, 502, { error: { code: err.message || 'hub_error' } })
        }
      },
    }),
  )

  // 未配置的新设备:凭配对码换 token 并落盘配置
  disposers.push(
    ctx.webServer.register({
      kind: 'exact',
      path: '/api/cross-device/pairing/claim',
      handler: async (req, res) => {
        if (!guard(req, res)) return
        if (req.method !== 'POST') {
          json(res, 405, { error: { code: 'method_not_allowed' } })
          return
        }
        try {
          const body = await readBody(req)
          const hubUrl = typeof body.hub_url === 'string' ? body.hub_url.trim().replace(/\/+$/, '') : ''
          const code = typeof body.code === 'string' ? body.code.trim() : ''
          if (!/^https?:\/\//.test(hubUrl)) {
            json(res, 400, { error: { code: 'invalid_hub_url' } })
            return
          }
          if (!/^[0-9]{6}$/.test(code)) {
            json(res, 400, { error: { code: 'invalid_code' } })
            return
          }
          // 认领接口本身免鉴权:此刻本机还没有任何凭据。
          const resp = await fetch(hubUrl + '/api/v1/pairing/claim', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ code }),
            signal: AbortSignal.timeout(15000),
          })
          const payload = await resp.json().catch(() => null)
          if (!resp.ok || !payload || typeof payload.token !== 'string') {
            json(res, resp.status === 429 ? 429 : 400, {
              error: { code: (payload && payload.error && payload.error.code) || 'pairing_failed' },
            })
            return
          }
          config.hub_url = hubUrl
          config.hub_token = payload.token
          // 服务端把凭据绑定到自己分配的 device_id。本地必须改用这个 id,
          // 否则后续写入会因身份不一致被 device_mismatch 拒绝。
          if (typeof payload.device_id === 'string' && payload.device_id) {
            config.device_id = payload.device_id
          }
          config.enabled = true
          writeJson(CONFIG_FILE, config)
          syncHubScope()
          void beat()
          void scanAndPush()
          json(res, 200, { ok: true, device_id: config.device_id, device_name: config.device_name })
        } catch (err) {
          json(res, 502, { error: { code: String(err && err.message) } })
        }
      },
    }),
  )

  disposers.push(
    ctx.webServer.register({
      kind: 'exact',
      path: '/api/cross-device/sidebar',
      handler: async (req, res) => {
        if (!guard(req, res)) return
        if (!configured()) {
          json(res, 200, { devices: [], disabled: true })
          return
        }
        try {
          const scope = JSON.stringify([config.hub_url, config.hub_token])
          json(res, 200, await readSidebar(scope, cursor => client.sidebar(cursor)))
        } catch (err) {
          json(res, err.status === 401 ? 401 : 502, { error: { code: err.message || 'hub_error' } })
        }
      },
    }),
  )

  disposers.push(
    ctx.webServer.register({
      kind: 'exact',
      path: '/api/cross-device/messages',
      handler: async (req, res) => {
        if (!guard(req, res)) return
        if (!configured()) {
          json(res, 200, { session_id: null, messages: [], latest_seq: 0, has_more: false })
          return
        }
        try {
          const url = new URL(req.url, 'http://local')
          const sessionId = url.searchParams.get('session_id')
          const sinceSeq = Number(url.searchParams.get('since_seq') || 0)
          const limit = Number(url.searchParams.get('limit') || 100)
          if (!sessionId) {
            json(res, 400, { error: { code: 'session_id_required' } })
            return
          }
          json(res, 200, await client.messages(sessionId, sinceSeq, limit))
        } catch (err) {
          json(res, 502, { error: { code: err.message || 'hub_error' } })
        }
      },
    }),
  )

  let nextEnrollmentNotice = 0
  const deployment = readJson(new URL('./deployment.json', import.meta.url), {})
  disposers.push(registerWebAccess({
    notifyEnrollment() {
      if (process.platform !== 'darwin' || process.env.DSH_BRIDGE_DESKTOP_NOTIFICATIONS === '0' || Date.now() < nextEnrollmentNotice) return
      nextEnrollmentNotice = Date.now() + 60000
      execFile('/usr/bin/osascript', ['-e', 'display notification "新的 Mac 已加入你的 Google 账号设备列表。打开「跨设备」可查看或撤销。" with title "DSH 跨设备"'],
        { timeout: 3000 }, () => {})
    },
    defaultHub: process.env.DSH_BRIDGE_HUB_URL || deployment?.hub_url,
    ctx,
    getConfig: () => config,
    saveIdentity(identity) {
      const next = { ...config, web: identity }
      writeJson(CONFIG_FILE, next)
      config = next
    },
    json, readBody, guard,
  }))

  /* ── 定时器与卸载清理 ─────────────────────────────────────────────────── */
  const timers = []
  timers.push(setInterval(() => void beat(), HEARTBEAT_MS))
  timers.push(setInterval(() => void scanAndPush(), SCAN_MS))
  void beat()
  void scanAndPush()

  ctx.effect(() => () => {
    stopped = true
    watcher?.close()
    persist()
    for (const t of timers) clearInterval(t)
    if (backoffTimer) clearTimeout(backoffTimer)
    backoffTimer = null
    queued = []
    for (const dispose of disposers) {
      try {
        dispose()
      } catch {
        /* 路由可能已被宿主一并回收 */
      }
    }
  }, 'dsh-cross-device: timers and routes')
}
