import assert from 'node:assert/strict';
import {once} from 'node:events';
import test from 'node:test';
import express from 'express';
import {installSealedUploads} from '../backend/sealed-uploads.mjs';
import {parseUploadPins, sealDataset} from '../sealed-upload-client.mjs';

const route = '/api/sealed-uploads';
const fields = ['mrTd', 'mrConfigId', 'rtMr0', 'rtMr1', 'rtMr2', 'rtMr3'];
const pins = parseUploadPins(JSON.stringify(Object.fromEntries(fields.map((name, index) =>
  [name, String(index).repeat(96)]))));
const dataset = {title: 'Synthetic contribution', content: 'Data for the sealed-upload regression test.'};

function verifiedFixture(bytes) {
  const report = Object.fromEntries(fields.map(name => [name, Buffer.from(pins[name], 'hex')]));
  report.reportData = bytes;
  return {report: {asTd10: () => report}, status: 'UpToDate', advisory_ids: []};
}

test('sealed contributions are confidential on the wire, bound to one session and accepted once', async t => {
  const app = express();
  app.use(express.json());
  let stored = 0;
  installSealedUploads(app, {
    enabled: true,
    authenticated(req, res, next) {
      req.wallet = req.get('x-test-wallet');
      req.sessionHash = req.get('x-test-session');
      if (!req.wallet || !req.sessionHash) return res.sendStatus(401);
      next();
    },
    attestationClient: {getQuote: async hash => ({quote: hash.toString('hex')})},
    collateralForQuote: async () => ({}),
    saveDataset(req, res, body) {
      assert.equal(req.wallet, 'owner');
      assert.deepEqual(body, dataset);
      stored++;
      res.status(201).json({ok: true});
    }
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  async function request(path, body, wallet = 'owner', session = 'signed-session') {
    const response = await fetch('http://127.0.0.1:' + server.address().port + path, {
      method: 'POST',
      headers: {'content-type': 'application/json', 'x-test-wallet': wallet, 'x-test-session': session},
      body: JSON.stringify(body)
    });
    return {status: response.status, body: await response.json()};
  }
  const api = async (path, body) => {
    const result = await request(path, body);
    assert.equal(result.status, 200);
    return result.body;
  };
  let envelope;
  await sealDataset((path, body) => {
    if (path !== route) return api(path, body);
    envelope = body;
  }, 'owner', pins, dataset, verifiedFixture);
  assert.doesNotMatch(JSON.stringify(envelope), /Synthetic contribution|regression test/);
  assert.equal((await request(route, envelope, 'outsider')).status, 409);
  assert.equal((await request(route, envelope, 'owner', 'other-session')).status, 409);
  const attempts = await Promise.all([request(route, envelope), request(route, envelope)]);
  assert.deepEqual(attempts.map(x => x.status).sort(), [201, 409]);
  assert.equal(stored, 1);

  await assert.rejects(sealDataset((path, body) => {
    assert.notEqual(path, route, 'the client must not upload after measurement verification fails');
    return api(path, body);
  }, 'owner', {...pins, rtMr3: 'f'.repeat(96)}, dataset, verifiedFixture), /could not be verified/);

  await assert.rejects(sealDataset((path, body) => {
    assert.notEqual(path, route, 'a generic nonce quote must not authorize an upload key');
    return api(path, body);
  }, 'owner', pins, dataset, bytes => verifiedFixture(Buffer.concat([bytes.subarray(0, 32), Buffer.alloc(32)]))), /could not be verified/);

  await sealDataset((path, body) => {
    if (path !== route) return api(path, body);
    envelope = body;
  }, 'owner', pins, dataset, verifiedFixture);
  const bytes = Buffer.from(envelope.ciphertext, 'base64');
  bytes[0] ^= 1;
  assert.equal((await request(route, {...envelope, ciphertext: bytes.toString('base64')})).status, 400);
  assert.equal((await request(route, envelope)).status, 409);
  assert.equal(stored, 1);
});
