import assert from 'node:assert/strict';
import {once} from 'node:events';
import fs from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import express from 'express';
import {installPrivateCircuitTracing} from '../backend/private-circuit-tracing.mjs';
import {parseUploadPins, submitSealed, verifyBoundQuote} from '../sealed-upload-client.mjs';
import {circuitProtocol, circuitResultProtocol} from '../sealed-upload-crypto.mjs';

test('private tracing seals the prompt, constrains worker output, and attests the summary', async t => {
  const base = '/api/private-circuit-tracing';
  const scope = 'first-three-continuation-tokens';
  const model = 'google/gemma-2-2b-it';
  const prompt = 'Synthetic prompt for local circuit tracing.';
  const expected = {model, scope, features: [{layer: 3, feature: 72, relativeInfluence: 'high'}]};
  const fields = ['mrTd', 'mrConfigId', 'rtMr0', 'rtMr1', 'rtMr2', 'rtMr3'];
  const pins = parseUploadPins(JSON.stringify(Object.fromEntries(fields.map((key, i) => [key, String(i).repeat(96)]))));
  const fixture = bytes => ({
    status: 'UpToDate', advisory_ids: [],
    report: {asTd10: () => ({
      reportData: bytes, ...Object.fromEntries(fields.map(key => [key, Buffer.from(pins[key], 'hex')]))
    })}
  });
  let runs = 0;
  let includeTrace = false;
  const dir = await fs.mkdtemp(join(tmpdir(), 'loom-ct-'));
  const socket = join(dir, 'w.sock');
  const worker = createServer(async (req, res) => {
    if (req.url === '/health') {
      res.end(JSON.stringify({model, scope, ready: true}));
      return;
    }
    let body = '';
    for await (const part of req) body += part;
    assert.deepEqual(JSON.parse(body), {prompt});
    runs++;
    res.end(JSON.stringify(includeTrace ? {...expected, activationTrace: ['restricted']} : expected));
  }).listen(socket);
  await once(worker, 'listening');

  const app = express();
  app.use(express.json());
  installPrivateCircuitTracing(app, {
    env: {ENABLE_PRIVATE_CIRCUIT_TRACING: 'true', CIRCUIT_TRACING_SOCKET: socket},
    approvedHost: true,
    authenticated(req, res, next) {
      req.wallet = req.get('x-wallet');
      req.sessionHash = req.get('x-session');
      if (!req.wallet || !req.sessionHash) return res.sendStatus(401);
      next();
    },
    attestationClient: {getQuote: async bytes => ({quote: bytes.toString('hex')})},
    collateralForQuote: async () => ({})
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await Promise.all([worker, server].map(listener => new Promise(resolve => listener.close(resolve))));
    await fs.rm(dir, {recursive: true, force: true});
  });

  const origin = 'http://127.0.0.1:' + server.address().port;
  const status = await (await fetch(origin + base + '/status')).json();
  assert.equal(status.enabled, true);
  const unauthenticated = await fetch(origin + base + '/challenge', {
    method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({nonce: '1'.repeat(64)})
  });
  assert.equal(unauthenticated.status, 401);

  const api = async (path, payload) => {
    assert.doesNotMatch(JSON.stringify(payload), /Synthetic prompt/);
    const response = await fetch(origin + path, {
      method: 'POST', headers: {'content-type': 'application/json', 'x-wallet': 'owner', 'x-session': 'verified'},
      body: JSON.stringify(payload)
    });
    const value = await response.json();
    if (!response.ok) throw Error(value.error);
    return value;
  };
  const run = purpose => submitSealed(api, 'owner', pins, {prompt, consent: true}, {
    base, purpose, verifyQuote: fixture, plaintextLimit: 4096,
    async verifyResult({report, attestation}, collateral, descriptor) {
      assert.equal(report.id, descriptor.id);
      await verifyBoundQuote(attestation.quote, collateral, pins,
        new TextEncoder().encode(JSON.stringify(report)), circuitResultProtocol, fixture);
    }
  });
  const result = await run(circuitProtocol);
  assert.deepEqual(result.report.features, expected.features);
  assert.doesNotMatch(JSON.stringify(result), /Synthetic prompt|activationTrace/);
  assert.equal(runs, 1);
  await assert.rejects(run('dataloom-sealed-upload-xwing-v1'), /Invalid sealed upload challenge/);
  assert.equal(runs, 1);

  await assert.rejects(verifyBoundQuote(result.attestation.quote, {}, pins,
    new TextEncoder().encode(JSON.stringify({...result.report, features: []})), circuitResultProtocol, fixture),
  /Attestation mismatch/);
  includeTrace = true;
  await assert.rejects(run(circuitProtocol), /No attested trace summary/);
  assert.equal(runs, 2);
});
