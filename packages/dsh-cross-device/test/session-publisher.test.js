import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import fs from 'node:fs'
import { EventEmitter } from 'node:events'
import { join } from 'node:path'
import { test } from 'node:test'
import { setImmediate as settle } from 'node:timers/promises'
import { zstdCompressSync } from 'node:zlib'

test('unchanged session files retry unacknowledged messages after metadata failure or restart', async t => {
  const dir = mkdtempSync(join(os.tmpdir(), 'dsh-publisher-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  // Both the publisher and scanner locate their durable state when imported.
  const home = t.mock.method(os, 'homedir', () => dir)
  let notify = () => {}
  const watcher = t.mock.method(fs, 'watch', (_root, _options, onChange) => {
    notify = onChange
    return Object.assign(new EventEmitter(), { close() {} })
  })
  t.after(() => { watcher.mock.restore(); syncBuiltinESMExports() })
  syncBuiltinESMExports()
  let apply
  try { ({ apply } = await import('../lib/index.js')) }
  finally { home.mock.restore(); syncBuiltinESMExports() }

  const configDir = join(dir, '.dsh/cross-device')
  const sessionDir = join(dir, '.dsh/sessions/project/session-synthetic')
  mkdirSync(configDir, { recursive: true })
  mkdirSync(sessionDir, { recursive: true })
  const config = { enabled: true, device_id: 'fixture', hub_token: 'test', hub_url: 'https://fixture.test' }
  writeFileSync(join(configDir, 'config.json'), JSON.stringify(config))
  const file = join(sessionDir, 'session.v4.jsonl.zstd')
  function writeMessages(count) {
    const events = [{ type: 'session', id: 'synthetic', createdAt: 1000 }]
    for (let seq = 1; seq <= count; seq++) events.push({ type: 'user/message', seq, time: seq * 1000,
      data: { id: 'message-' + seq, content: 'fixture ' + seq } })
    writeFileSync(file, zstdCompressSync(events.map(event => JSON.stringify(event)).join('\n')))
    utimesSync(file, count, count)
    notify('change', 'project/session-synthetic/session.v4.jsonl.zstd')
  }
  writeMessages(1)
  const stateFile = join(configDir, 'state.json')
  // Upgrade from an old cache that recorded the mtime before confirming delivery.
  writeFileSync(stateFile, JSON.stringify({ hub_url: config.hub_url, sessions: { synthetic: { pushed: 0 } },
    files: { [file]: { mtime: statSync(file).mtimeMs, session_id: 'synthetic' } } }))
  let failMetadata = true
  let uploadStatus = 200
  const attempts = []
  let metaCalls = 0
  let acceptMetadata = true
  let recreated = false
  let duplicateMessages = false
  t.mock.method(globalThis, 'fetch', async (url, { body }) => {
    if (url.endsWith('/sessions/sync') && failMetadata) return Response.json({}, { status: 503 })
    if (url.endsWith('/sessions/sync')) {
      metaCalls++
      return Response.json({ accepted: acceptMetadata ? JSON.parse(body).sessions.map(s => s.session_id) : [], rejected: [], empty_message_sessions: recreated ? ['synthetic'] : [] })
    }
    if (url.endsWith('/messages')) {
      const ids = JSON.parse(body).messages.map(m => m.msg_id)
      attempts.push(ids)
      if (uploadStatus !== 200) return Response.json({}, { status: uploadStatus })
      return Response.json({ inserted: duplicateMessages ? [] : ids.map(msg_id => ({ msg_id })), duplicates: duplicateMessages ? ids : [] })
    }
    return Response.json({})
  })
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] })
  let dispose
  function start() {
    apply({ webServer: { register: () => () => {} }, effect: setup => { dispose = setup() } })
  }
  t.after(() => dispose?.())
  start()
  await settle()
  assert.deepEqual(attempts, [])
  failMetadata = false
  t.mock.timers.tick(15_000)
  await settle()
  assert.deepEqual(attempts, [['message-1']])

  const calls = metaCalls
  const disk = statSync(stateFile, { bigint: true }).ino
  for (let i = 0; i < 4; i++) { t.mock.timers.tick(15_000); await settle() }
  assert.equal(statSync(stateFile, { bigint: true }).ino, disk)
  assert.equal(metaCalls, calls)
  writeMessages(2)
  acceptMetadata = false
  t.mock.timers.tick(15_000)
  await settle()
  assert.deepEqual(attempts, [['message-1']])
  acceptMetadata = true
  uploadStatus = 503
  t.mock.timers.tick(15_000)
  await settle()
  assert.deepEqual(attempts.at(-1), ['message-2'])
  assert.equal(JSON.parse(readFileSync(stateFile)).sessions.synthetic.pushed, 1)
  dispose()
  uploadStatus = 200
  start()
  await settle()
  t.mock.timers.tick(15_000)
  await settle()
  assert.deepEqual(attempts, [['message-1'], ['message-2'], ['message-2']])
  assert.equal(JSON.parse(readFileSync(stateFile)).sessions.synthetic.pushed, 2)

  writeMessages(3)
  uploadStatus = 503
  const before = attempts.length
  for (const delay of [15_000, 1000, 2000]) {
    t.mock.timers.tick(delay)
    await settle()
  }
  assert.equal(attempts.length, before + 3)
  uploadStatus = 200
  t.mock.timers.tick(15_000)
  await settle()
  assert.deepEqual(attempts.at(-1), ['message-3'])
  assert.equal(JSON.parse(readFileSync(stateFile)).sessions.synthetic.pushed, 3)

  writeMessages(4)
  uploadStatus = 403
  const beforeForbidden = attempts.length
  for (let i = 0; i < 2; i++) {
    t.mock.timers.tick(15_000)
    await settle()
  }
  assert.equal(attempts.length, beforeForbidden + 1)

  // A restored Hub at the same URL can recreate metadata but still lack old messages.
  recreated = duplicateMessages = true
  uploadStatus = 200
  writeMessages(5)
  t.mock.timers.tick(15_000)
  await settle()
  assert.equal(JSON.parse(readFileSync(stateFile)).sessions.synthetic.pushed, 0)
  t.mock.timers.tick(15_000)
  await settle()
  assert.deepEqual(attempts.at(-1), ['message-1', 'message-2', 'message-3', 'message-4', 'message-5'])
  assert.equal(JSON.parse(readFileSync(stateFile)).sessions.synthetic.pushed, 5)
})
