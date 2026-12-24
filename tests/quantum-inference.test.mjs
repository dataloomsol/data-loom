import assert from 'node:assert/strict';
import {once} from 'node:events';
import test from 'node:test';
import express from 'express';
import {installQuantumInference, installPrivateUncensoredInference} from '../backend/quantum-inference.mjs';
import {submitSealed} from '../sealed-upload-client.mjs';
import {inferenceProtocol, uncensoredInferenceProtocol} from '../sealed-upload-crypto.mjs';

for (const {base, install, purpose, model} of [
  {base: '/api/quantum-inference', install: installQuantumInference, purpose: inferenceProtocol},
  {base: '/api/private-uncensored-inference', install: installPrivateUncensoredInference,
    purpose: uncensoredInferenceProtocol, model: 'test/reviewed-model'}
]) test(base + ' authenticates both directions and releases only verified answers', async t => {
  const prompt = 'Private test prompt';
  const answer = 'Private test answer';
  const fields = ['mrTd', 'mrConfigId', 'rtMr0', 'rtMr1', 'rtMr2', 'rtMr3'];
  const pins = Object.fromEntries(fields.map(key => [key, '0'.repeat(96)]));
  const verifyQuote = reportData => ({
    status: 'UpToDate', advisory_ids: [],
    report: {asTd10: () => ({reportData, ...Object.fromEntries(fields.map(key => [key, Buffer.alloc(48)]))})}
  });
  let fail = false;
  let runs = 0;
  const app = express();
  app.use(express.json());
  install(app, {
    env: {ENABLE_QUANTUM_INFERENCE: 'true', QUANTUM_INFERENCE_WALLETS: 'allowed',
      ENABLE_PRIVATE_UNCENSORED_INFERENCE: 'true', PRIVATE_UNCENSORED_INFERENCE_WALLETS: 'allowed',
      PRIVATE_UNCENSORED_INFERENCE_MODELS: model, CONFIDENTIAL_READY: 'true', PHALA_STARTUP_RECEIPT: 'startup'},
    protectedRuntime: true, approvedHost: true,
    attestationClient: {getQuote: async data => ({quote: data.toString('hex')})},
    collateralForQuote: async () => ({}),
    authenticated(req, res, next) {
      req.wallet = req.get('x-wallet');
      req.sessionHash = 'session';
      return req.wallet ? next() : res.sendStatus(401);
    },
    async complete({messages, model: selectedModel}) {
      assert.equal(selectedModel, model);
      runs++;
      assert.deepEqual(messages, [{role: 'user', content: prompt}]);
      if (fail) throw Error('Receipt failed');
      return {answer, evidence: {provider: 'phala', receiptId: 'verified-receipt'}};
    }
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = 'http://127.0.0.1:' + server.address().port;
  let tamper = false;
  const api = async (path, body) => {
    assert.ok(!JSON.stringify(body).includes(prompt));
    const response = await fetch(origin + path, {
      method: 'POST', headers: {'content-type': 'application/json', 'x-wallet': 'allowed'},
      body: JSON.stringify(body)
    });
    const value = await response.json();
    if (!response.ok) throw Error(value.error);
    if (path === base) {
      assert.deepEqual(Object.keys(value).sort(), ['ciphertext', 'id', 'iv']);
      assert.ok(!JSON.stringify(value).includes(answer));
      if (tamper) value.iv = (value.iv[0] === '0' ? '1' : '0') + value.iv.slice(1);
    }
    return value;
  };
  const run = (measurements, selectedModel = model) => submitSealed(api, 'allowed', measurements,
    {prompt, consent: true, ...(selectedModel && {model: selectedModel})}, {
    base, purpose, encryptedResponse: true, verifyQuote
  });

  const unauthorized = await fetch(origin + base + '/challenge', {
    method: 'POST', headers: {'content-type': 'application/json', 'x-wallet': 'other'},
    body: JSON.stringify({nonce: '0'.repeat(64)})
  });
  assert.equal(unauthorized.status, 403);
  await assert.rejects(run({...pins, mrTd: '1'.repeat(96)}), /could not be verified/);
  if (model) await assert.rejects(run(pins, 'unapproved/model'));
  assert.equal(runs, 0);
  assert.deepEqual(await run(pins), {answer, ...(model && {model}), evidence: {provider: 'phala', receiptId: 'verified-receipt'}});
  tamper = true;
  await assert.rejects(run(pins), {name: 'OperationError'});
  fail = true;
  await assert.rejects(run(pins), /verified encrypted answer was unavailable/);
});
