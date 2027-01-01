import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import express from 'express';
import bs58 from 'bs58';
import nacl from 'tweetnacl';
import {openDb} from '../backend/db.mjs';
import {installDataCommissions} from '../backend/data-commissions.mjs';
import {submitSealed} from '../sealed-upload-client.mjs';

test('commission checks sealed coverage before checkout and unlocks after verified payment', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-commission-'));
  const db = await openDb({DATA_DIR: dir});
  const objects = new Map();
  const storage = {put: (id, value) => objects.set(id, value), get: id => objects.get(id), remove: id => objects.delete(id)};
  const app = express();
  app.use(express.json());
  const buyer = bs58.encode(nacl.sign.keyPair().publicKey);
  const contributor = bs58.encode(nacl.sign.keyPair().publicKey);
  const outsider = bs58.encode(nacl.sign.keyPair().publicKey);
  const mission=randomUUID(), successfulMission=randomUUID(), source=randomUUID();
  const gap={goal:{idField:'id',categoryField:'label',category:'cracked'},entry:{id:source,missing:2}};
  let finalized = false;
  let quotes = 0;
  await installDataCommissions(app, {
    db, storage, approvedHost: true, payments: true,
    env: {ENABLE_DATA_COMMISSIONS: 'true', ENABLE_COMMISSION_REFERRALS: 'true', CONFIDENTIAL_RUNTIME: 'phala'},
    attestationClient: {getQuote: async data => ({quote: data.toString('hex')})},
    missions:{
      prepareGap:async (_db, input)=>input.buyer===buyer && [mission,successfulMission].includes(input.mission) && input.source===source ? gap : null,
      gapExclusions:async()=>new Set(['baseline-record','source-record'])
    },
    collateralForQuote: async () => ({}),
    authenticated(req, res, next) {req.wallet = req.get('x-wallet'); req.sessionHash = req.wallet; next();},
    async build({referral}) {quotes++; assert.deepEqual({...referral}, {recipient:outsider,amount:50000}); return {message: 'bound-transaction', simulation: true};},
    async verify(_signature, message) {assert.equal(message, 'bound-transaction'); if (!finalized) throw Error('Pending');}
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await db.close();
    await rm(dir, {recursive: true, force: true});
  });
  const base = '/api/data-commissions';
  async function call(wallet, path, body) {
    return fetch('http://127.0.0.1:' + server.address().port + path, {
      headers: {'x-wallet': wallet, 'content-type': 'application/json'},
      ...(body === undefined ? {} : {method: 'POST', body: JSON.stringify(body)})
    });
  }
  const spec = {contributor, brief: 'Collect labeled defects.', recordIdField: 'id', categoryField: 'label',
    quotas: [{category: 'cracked', minimum: 2}], price: 1000000, consent: true};
  const {code} = await (await call(outsider, base+'/referrals', {})).json();
  assert.equal((await (await call(outsider, base+'/referrals', {})).json()).code,code);
  const {code:self} = await (await call(buyer, base+'/referrals', {})).json();
  assert.equal((await call(buyer, base, {...spec,referralCode:self})).status,422);
  const {code:sellerCode} = await (await call(contributor, base+'/referrals', {})).json();
  assert.equal((await call(buyer, base, {...spec,referralCode:sellerCode})).status,422);
  assert.equal((await call(buyer, base, {...spec,referralCode:'0'.repeat(32)})).status,422);
  const {id} = await (await call(buyer, base, {...spec,referralCode:code})).json();
  const payouts=async wallet=>(await (await call(wallet,base+'/referrals')).json()).payouts;
  assert.deepEqual(await payouts(outsider),[]);
  const path = base + '/' + id;
  assert.equal((await call(outsider, path + '/claim', {consent: true})).status, 409);
  assert.equal((await call(contributor, path + '/claim', {consent: true})).status, 200);
  const submit = (records, commission=id) => submitSealed(async (url, body) => {
    assert.equal(Object.hasOwn(body, 'records'), false);
    const response=await call(contributor,url,body);
    return response.json();
  }, contributor, expectedPins, {id:commission, records, consent: true}, {
    base: base + '/delivery', purpose: 'dataloom-commission-delivery-xwing-v1',
    verifyQuote: bytes => ({
      status: 'UpToDate', advisory_ids: [],
      report: {asTd10: () => ({reportData: bytes, ...pins})}
    })
  });
  const pins = Object.fromEntries(['mrTd','mrConfigId','rtMr0','rtMr1','rtMr2','rtMr3'].map(key => [key, Buffer.alloc(48)]));
  const expectedPins = Object.fromEntries(Object.entries(pins).map(([key, value]) => [key, value.toString('hex')]));
  const invalid = [{id: 'A', label: 'cracked'}, {id: 'a', label: 'cracked'}];
  assert.equal((await submit(invalid)).report.passed, false);
  assert.equal((await call(buyer, path + '/checkout', {accept: true, version: 0})).status, 409);
  const valid = [{id: 'A', label: 'cracked'}, {id: 'B', label: 'cracked'}];
  assert.equal((await submit(valid)).report.passed, true);
  assert.equal((await call(buyer, path + '/download')).status, 404);
  for (let i = 0; i < 2; i++) assert.equal((await call(buyer, path + '/checkout', {accept: true, version: 0})).status, 200);
  assert.equal(quotes, 1);
  const signature = '1'.repeat(88);
  assert.equal((await call(buyer, path + '/confirm', {signature})).status, 409);
  assert.deepEqual(await payouts(outsider),[]);
  finalized = true;
  assert.equal((await call(buyer, path + '/confirm', {signature})).status, 200);
  assert.equal((await call(buyer, path + '/confirm', {signature})).status, 200);
  assert.deepEqual(await payouts(outsider),[{commission:id,amount:'50000',signature}]);
  assert.deepEqual(await payouts(contributor),[]);
  assert.equal((await call(outsider, path + '/download')).status, 404);
  assert.deepEqual((await (await call(buyer, path + '/download')).json()).records, valid);
  const order={contributor,brief:'Collect the missing records.',price:100000,consent:true,mission,source};
  assert.equal((await call(outsider,base+'/gap-orders',order)).status,409);
  const created=await call(buyer,base+'/gap-orders',order);
  assert.equal(created.status,201);
  const requested=await created.json();
  assert.equal(requested.kind,'gap-order');
  assert.equal(requested.quotas[0].minimum,2);
  assert.equal(Object.hasOwn(requested,'gap'),false);
  assert.equal((await call(buyer,base+'/gap-orders',order)).status,409);
  assert.equal((await call(contributor,base+'/'+mission+'/claim',{consent:true})).status,200);
  const rejected=await submit([{id:'BASELINE-record',label:'cracked'},{id:'source-record',label:'cracked'}],mission);
  assert.equal(rejected.error,'Delivery did not meet the gap order requirements.');
  assert.ok((await submit(valid,mission)).error);
  assert.equal((await call(buyer,base+'/'+mission+'/checkout',{accept:true,version:0})).status,409);
  assert.equal((await call(buyer,base+'/gap-orders',{...order,mission:successfulMission})).status,201);
  assert.equal((await call(contributor,base+'/'+successfulMission+'/claim',{consent:true})).status,200);
  assert.equal((await submit(valid,successfulMission)).report.passed,true);
  assert.equal((await call(buyer,base+'/'+successfulMission+'/download')).status,404);
});
