import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { manageVpnProfile } from '../lib/vpn-manager.js'

test('local Lima profile can be created, edited retaining secrets, and retried after a conflict', { skip: process.platform !== 'darwin' }, async t => {
  const root = await mkdtemp('/tmp/dsh-vpn-')
  t.after(() => rm(root, { recursive: true, force: true }))
  const bin = join(root, 'bin')
  await mkdir(bin)
  const fake = join(bin, 'limactl')
  await writeFile(fake, `#!/usr/bin/python3
import json, sys
from pathlib import Path
root = Path(__file__).resolve().parent
guest = root/'guest'
args = sys.argv[1:]
if args[0] == 'list':
    if guest.exists(): print('dsh-vpn-office')
elif args[0] == 'shell' and args[-3:-1] == ['python3', '-']:
    fields = json.loads(guest.read_text())
    if args[-1] != 'apply':
        fields.pop('password'); fields.pop('psk')
    print(json.dumps(fields))
elif args[-2:] == ['python3', '/usr/local/lib/dsh-vpn-configure']:
    conf = json.load(sys.stdin)
    conf['targets'] = {v['fingerprint']: v['host'] for v in conf['targets'].values()}
    guest.write_text(json.dumps(conf))
elif args[0] == 'edit' and (root/'fail-once').exists():
    (root/'fail-once').unlink()
    sys.exit(1)
`, { mode: 0o700 })
  const oldPath = process.env.PATH
  process.env.PATH = bin + ':' + oldPath
  t.after(() => { process.env.PATH = oldPath })
  const input = { id: 'office', label: 'Office', revision: '', gateway: 'vpn.example.test', username: 'demo',
    password: 'private-demo', psk: 'private-psk', targets: { ['b'.repeat(64)]: 'mac.example.test' } }
  await manageVpnProfile(root, input, true)
  const detail = await manageVpnProfile(root, { id: 'office' }, false)
  assert.equal(detail.gateway, input.gateway)
  assert.ok(!('password' in detail || 'psk' in detail))
  const text = await readFile(join(root, 'vpn/office/profile.json'), 'utf8')
  assert.doesNotMatch(text, /private-demo|private-psk/)
  await manageVpnProfile(root, { ...detail, password: '', psk: '', gateway: 'second.example.test' }, true)
  let applied = JSON.parse(await readFile(join(bin, 'guest')))
  assert.equal(applied.gateway, 'second.example.test')
  assert.equal(applied.password, input.password); assert.equal(applied.psk, input.psk)
  await assert.rejects(manageVpnProfile(root, { ...detail, password: '', psk: '' }, true), /vpn_profile_conflict/)
  const current = await manageVpnProfile(root, { id: 'office' }, false)
  await writeFile(join(bin, 'fail-once'), '')
  await assert.rejects(manageVpnProfile(root, { ...current, gateway: 'failed.example.test', psk: 'replacement' }, true), /vpn_apply_failed/)
  applied = JSON.parse(await readFile(join(bin, 'guest')))
  assert.equal(applied.gateway, current.gateway); assert.equal(applied.psk, input.psk)
  assert.deepEqual(await manageVpnProfile(root, { id: 'office' }, false), current)
})
