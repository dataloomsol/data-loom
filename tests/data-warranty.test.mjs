import test from 'node:test';
import assert from 'node:assert/strict';
import {passesWarranty} from '../backend/data-warranty.mjs';

test('warranty counts missing and invalid labels in the denominator and compares exact thresholds',()=>{
  const terms={field:'category',allowed:['home'],minimumBps:9800};
  const good=Array.from({length:98},()=>({category:'home'}));
  assert.equal(passesWarranty(JSON.stringify([...good,{}, {category:'unknown'}]),terms),true);
  assert.equal(passesWarranty(JSON.stringify([...good,{}, {category:'unknown'}, {}]),terms),false);
  assert.throws(()=>passesWarranty('[]',terms));
});

import express from 'express';
import {once} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {openDb} from '../backend/db.mjs';
import {hash} from '../backend/security.mjs';
import {installDataWarranty} from '../backend/data-warranty.mjs';

test('paid shortfall credit can be reused only after an expired unpaid checkout is proven',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'loom-warranty-'));
  const db=await openDb({DATA_DIR:dir});
  t.after(async()=>{await db.close?.();await rm(dir,{recursive:true,force:true});});
  const app=express();
  app.use(express.json());
  const dataset={id:randomUUID(),owner:'seller',price:1_000_000};
  const paid=randomUUID(),checkout=randomUUID();
  const source={owner:'seller',salt:'test-salt',content:'[{"category":"wrong"}]'};
  dataset.commitment=hash(source.salt+'\n'+source.content);
  let proven=false;
  const warranty=await installDataWarranty(app,{db,storage:{get:async()=>source},
    env:{ENABLE_DATA_WARRANTY:'true'},approvedHost:true,protectedRuntime:true,attestationClient:{},
    authenticated(req,_res,next){req.wallet=req.get('x-test-wallet');next();},
    async checkExpired(_rpc,quote,buyer){
      assert.deepEqual(quote,{reference:checkout,quoteSlot:20,lastValidBlockHeight:100});
      assert.equal(buyer,'buyer');
      return proven;
    }});
  const insertOrder=(id,state,signature)=>db.query(`INSERT INTO orders(id,buyer,dataset,seller,platform,price,seller_amount,
    platform_amount,message,tx,signature,created,expires,state) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [id,'buyer',dataset.id,'seller','platform',dataset.price,700000,300000,'message','tx',signature,Date.now(),Date.now()-1,state]);
  await insertOrder(paid,'paid','verified-test-signature');
  await db.query('INSERT INTO licenses VALUES(?,?,?,?,?,?)',[randomUUID(),'buyer',dataset.id,paid,'terms',Date.now()]);
  await warranty.bind(db,paid,dataset,{field:'category',allowed:['home'],minimumBps:9800,credit:200000,claimDays:1});
  const server=app.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const call=(action,wallet='buyer')=>fetch('http://127.0.0.1:'+server.address().port+'/api/data-warranty/'+paid+'/'+action,
    {method:'POST',headers:{'x-test-wallet':wallet}});
  assert.equal((await call('claim','other')).status,404);
  assert.deepEqual(await (await call('claim')).json(),{passed:false,credit:200000});
  assert.deepEqual(await (await call('claim')).json(),{passed:false,credit:200000});
  assert.equal(await warranty.eligible(db,{...dataset,owner:'other'},'buyer'),null);
  const credit=await warranty.eligible(db,dataset,'buyer');
  assert.deepEqual(credit,{claim:paid,amount:200000});
  await insertOrder(checkout,'prepared',null);
  assert.equal(await warranty.reserve(db,dataset,'buyer',checkout,credit,{quoteSlot:20,lastValidBlockHeight:100}),true);
  assert.equal(await warranty.eligible(db,dataset,'buyer'),null);
  assert.equal((await call('recover-credit')).status,409);
  proven=true;
  assert.deepEqual(await (await call('recover-credit')).json(),{available:true});
  assert.equal((await db.one('SELECT state FROM orders WHERE id=?',[checkout])).state,'abandoned');
  assert.deepEqual(await warranty.eligible(db,dataset,'buyer'),credit);
});
