import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtemp, rm} from 'node:fs/promises';
import {test} from 'node:test';
import express from 'express';
import {openDb} from '../backend/db.mjs';
import {installInferenceReplay} from '../backend/inference-replay.mjs';

test('replays an owner-approved prompt once and releases only approved comparison fields', async t => {
  const dir = await mkdtemp('/tmp/loom-replay-');
  const db = await openDb({DATA_DIR: dir});
  const app = express();
  app.use(express.json());
  const objects = new Map();
  const requests = [];
  const env = {
    ENABLE_INFERENCE_REPLAY: 'true', INFERENCE_REPLAY_BASELINE_MODEL: 'approved-v1',
    INFERENCE_REPLAY_CANDIDATE_MODEL: 'approved-v2', CONFIDENTIAL_RUNTIME: 'phala',
    CONFIDENTIAL_READY: 'true', PHALA_AI_API_KEY: 'fixture', PHALA_MODEL: 'startup',
    PHALA_STARTUP_RECEIPT: 'startup-receipt'
  };
  const prompt = 'Confidential case details';
  await installInferenceReplay(app, {
    db, env, protectedRuntime: true, approvedHost: true, attestationClient: {},
    authenticated(req, _res, next) { req.wallet = req.get('x-wallet'); next(); },
    storage: {
      async put(id, value) { objects.set(id, value); },
      async get(id) { return objects.get(id); },
      async remove(id) { objects.delete(id); }
    },
    // Envelope verification is covered by the existing sealed endpoint tests.
    sealedEndpoint(router, {base, authenticated, accept}) {
      router.post(base, authenticated, (req, res) => accept(req, res, req.body));
    },
    async infer({model, messages}) {
      const replayId = requests.push({model, messages});
      return {
        answer: JSON.stringify({approved: model === 'approved-v1', internal: 'private output'}),
        evidence: {provider: 'phala', receiptId: replayId > 2 ? 'duplicate' : 'receipt-' + replayId,
          verifiedAt: new Date().toISOString()}
      };
    }
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await db.close();
    await rm(dir, {recursive: true, force: true});
  });
  async function call(path, {wallet = 'owner', body, method = body ? 'POST' : 'GET'} = {}) {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/inference-replay${path}`, {
      method, headers: {'x-wallet': wallet, 'content-type': 'application/json'},
      body: body && JSON.stringify(body)
    });
    return {status: response.status, data: response.status === 204 ? null : await response.json()};
  }

  const body = {prompt, checks: [{key: 'approved', type: 'boolean', equals: true}], consent: true};
  assert.equal((await call('/status')).data.enabled, true);
  env.PHALA_STARTUP_RECEIPT = '';
  assert.equal((await call('', {body})).status, 503);
  env.PHALA_STARTUP_RECEIPT = 'verified-startup';

  const saved = await call('', {body});
  assert.equal(saved.status, 201);
  const path = '/' + saved.data.id;
  assert.equal((await call(path, {wallet: 'outsider'})).status, 404);
  assert.equal((await call(path + '/run', {wallet: 'outsider', body: {consent: true}})).status, 404);
  const run = () => call(path + '/run', {body: {consent: true}});
  const complete = (await Promise.all([run(), run()])).find(item => item.data.state === 'complete');
  assert.deepEqual(complete.data.summary.fields, [{field: 'approved', changed: true, check: 'started-failing'}]);
  assert.equal(complete.data.summary.receipts.length, 2);
  assert.doesNotMatch(JSON.stringify(complete.data), /Confidential case details|private output/);
  assert.deepEqual(requests.map(request => request.model), ['approved-v1', 'approved-v2']);
  assert.deepEqual(requests[0].messages, requests[1].messages);
  assert.equal(requests[0].messages[1].content, prompt);
  assert.equal(objects.has(saved.data.id), false);

  assert.equal((await call(path, {method: 'DELETE'})).status, 204);
  const second = await call('', {body});
  assert.equal((await call('/' + second.data.id + '/run', {body: {consent: true}})).status, 429);
  const other = await call('', {wallet: 'other', body});
  const failedPath = '/' + other.data.id;
  assert.equal((await call(failedPath + '/run', {wallet: 'other', body: {consent: true}})).status, 422);
  assert.equal((await call(failedPath, {wallet: 'other'})).data.summary, null);
  assert.equal((await call(failedPath, {wallet: 'other', method: 'DELETE'})).status, 204);
  assert.equal(objects.has(other.data.id), false);
});
