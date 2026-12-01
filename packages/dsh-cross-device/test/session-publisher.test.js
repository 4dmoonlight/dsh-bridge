import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setImmediate as settle } from 'node:timers/promises'
import { zstdCompressSync } from 'node:zlib'

test('unchanged session files retry unacknowledged messages after metadata failure or restart', async t => {
  const dir = mkdtempSync(join(os.tmpdir(), 'dsh-publisher-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  // Both the publisher and scanner locate their durable state when imported.
  const home = t.mock.method(os, 'homedir', () => dir)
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
  }
  writeMessages(1)
  const stateFile = join(configDir, 'state.json')
  // Upgrade from an old cache that recorded the mtime before confirming delivery.
  writeFileSync(stateFile, JSON.stringify({ hub_url: config.hub_url, sessions: { synthetic: { pushed: 0 } },
    files: { [file]: { mtime: statSync(file).mtimeMs, session_id: 'synthetic' } } }))
  let failMetadata = true
  let uploadStatus = 200
  const attempts = []
  t.mock.method(globalThis, 'fetch', async (url, { body }) => {
    if (url.endsWith('/sessions/sync') && failMetadata) return Response.json({}, { status: 503 })
    if (url.endsWith('/messages')) {
      const ids = JSON.parse(body).messages.map(m => m.msg_id)
      attempts.push(ids)
      if (uploadStatus !== 200) return Response.json({}, { status: uploadStatus })
      return Response.json({ inserted: ids.map(msg_id => ({ msg_id })), duplicates: [] })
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

  writeMessages(2)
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
})
