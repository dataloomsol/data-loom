import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import express from 'express';
import {openDb} from '../backend/db.mjs';
import {installDataRoyalties} from '../backend/data-royalties.mjs';

test('only source owners can approve a royalty schedule pinned to dataset versions', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'loom-royalty-'));
  const db = await openDb({DATA_DIR: directory});
  const source = randomUUID();
  const derivative = randomUUID();
  for (const [id, owner] of [[source, 'source-owner'], [derivative, 'seller']]) {
    await db.query(`INSERT INTO datasets(id,owner,title,category,description,preview,object_key,commitment,fingerprint,price,license,state,created,analysis)
      VALUES(?,?,?,?,?,?,?,?,?,?,'commercial-v1','draft',?,?)`,
    [id, owner, owner, 'Imported', 'description', 'preview', id, 'commitment-' + id, id, 100001, Date.now(), '{}']);
  }
  const app = express();
  app.use(express.json());
  const royalties = await installDataRoyalties(app, {
    db, authenticated(req, _res, next) {req.wallet = req.get('x-wallet'); next();}
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await db.close();
    await rm(directory, {recursive: true, force: true});
  });
  const path = '/api/data-royalties/' + derivative;
  const post = (wallet, route, value) => fetch('http://127.0.0.1:' + server.address().port + route, {
    method: 'POST', headers: {'content-type': 'application/json', 'x-wallet': wallet}, body: JSON.stringify(value)
  });
  const terms = {sources: [{dataset: source, basisPoints: 1500}], consent: true};
  assert.equal((await post('other', path, terms)).status, 409);
  const created = await post('seller', path, terms);
  assert.equal(created.status, 201);
  const {agreements: [agreement]} = await created.json();
  assert.equal(agreement.derivativeCommitment, 'commitment-' + derivative);
  assert.equal(agreement.sourceCommitment, 'commitment-' + source);
  assert.equal(await royalties.schedule(db, derivative, 100001), null);
  const approve = path + '/' + source + '/approve';
  assert.equal((await post('seller', approve, {consent: true})).status, 404);
  assert.equal((await post('source-owner', approve, {consent: true})).status, 200);
  assert.equal((await post('seller', path, terms)).status, 409);
  assert.deepEqual(await royalties.schedule(db, derivative, 100001), [{source, recipient:'source-owner', amount:'15000'}]);
  assert.deepEqual(await royalties.schedule(db, source, 100001), []);
});
