import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { rootCertificates } from 'node:tls';
import { test } from 'node:test';
import { call, startHub } from './helpers.js';

test('frps admits an enrolled credential only for its own private proxy and rejects it after revocation', async t => {
  const port = createServer().listen(0, '127.0.0.1');
  await once(port, 'listening');
  const hookPort = port.address().port;
  await new Promise(resolve => port.close(resolve));
  const hub = await startHub({ stcp: { host: 'frp.example.test', port: 6010, ca: rootCertificates[0], hookPort } });
  t.after(() => hub.stop());
  const enroll = name => hub.app.db.web.signInGoogle({ deviceId: null, subject: 'test-subject', deviceName: name });
  const mac = enroll('Mac');
  const owner = enroll('Owner');
  const web = '/api/v1/web/relay';
  const response = await call(hub.url, web + '/enroll', { method: 'POST', token: mac.token, body: { fingerprint: 'b'.repeat(64) } });
  const { user, ticket, secret } = response.json.stcp;
  const client = { user, metas: { ticket } };
  const proxy = { user: client, proxy_type: 'stcp', proxy_name: user + '.bridge', sk: secret };
  const hook = async (op, content) => (await call('http://127.0.0.1:' + hookPort, '/frp?op=' + op, {
    token: null, method: 'POST', body: { op, content },
  })).json.reject;
  assert.equal(await hook('Login', client), false);
  assert.equal(await hook('Login', { ...client, user: owner.device_id }), true);
  assert.equal(await hook('NewProxy', proxy), false);
  assert.equal(await hook('NewProxy', { ...proxy, proxy_name: owner.device_id + '.bridge' }), true);
  assert.equal(await hook('NewProxy', { ...proxy, proxy_type: 'tcp' }), true);
  assert.equal((await call(hub.url, '/frp?op=Login', { token: null, method: 'POST', body: client })).status, 404);
  assert.equal((await call(hub.url, web + '/revoke', { token: owner.token, method: 'POST', body: { device_id: user } })).status, 200);
  assert.equal(await hook('Login', client), true);
  assert.equal(await hook('NewProxy', proxy), true);
});
