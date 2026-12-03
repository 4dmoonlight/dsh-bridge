import test from 'node:test';
import assert from 'node:assert/strict';
import { StateHistory } from '../src/state-history.js';
import { startHub, call } from './helpers.js';

test('read cursors recover after missed changes, isolate Google scopes and reset on eviction or restart', () => {
  const history = new StateHistory(2);
  const rows = [{ device_id: 'a', status: 'online' }, { device_id: 'b', status: 'online' }];
  const page = history.read('one', 'start', rows);
  history.touch('one', 'b');
  const caught = history.read('one', page.cursor, rows);
  assert.deepEqual(caught.devices, [rows[1]]);
  assert.equal(caught.base, page.cursor);
  assert.equal(history.read('two', page.cursor, []).mode, 'snapshot');
  history.touch('one', 'b');
  history.touch('one', 'a');
  assert.equal(history.read('one', page.cursor, rows).mode, 'snapshot');
  assert.equal(new StateHistory().read('one', caught.cursor, rows).mode, 'snapshot');
});

test('sidebar catches up changes made during a disconnect and Google discovery does not mix sync credentials', async t => {
  const hub = await startHub();
  t.after(() => hub.stop());
  const get = path => call(hub.url, path);
  const post = (path, body) => call(hub.url, path, { method: 'POST', body });
  await post('/api/v1/devices/heartbeat', { device_id: 'test', device_name: 'Fixture', platform: 'macos' });
  const page = (await get('/api/v1/sidebar?since=start')).json;
  assert.equal(page.mode, 'snapshot');
  await post('/api/v1/sessions/sync', { device_id: 'test', sessions: [{ session_id: 's', title: 'Fixture session' }] });
  await post('/api/v1/sessions/s/messages', { device_id: 'test', messages: [{ msg_id: 'm', role: 'user', content: 'fixture' }] });
  const delta = (await get('/api/v1/sidebar?since=' + page.cursor)).json;
  assert.equal(delta.mode, 'delta');
  assert.equal(delta.devices[0].sessions[0].latest_seq, 1);
  assert.deepEqual((await get('/api/v1/sidebar?since=' + delta.cursor)).json.devices, []);
  const other = hub.app.db.web.signInGoogle({ deviceId: null, subject: 'other', deviceName: 'other' });
  const isolated = await call(hub.url, '/api/v1/web/relay/devices?since=' + delta.cursor, { token: other.token });
  assert.equal(isolated.json.mode, 'snapshot');
  assert.deepEqual(isolated.json.devices, []);
});
