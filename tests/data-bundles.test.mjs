import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import express from 'express';
import bs58 from 'bs58';
import {openDb} from '../backend/db.mjs';
import {installDataBundles} from '../backend/data-bundles.mjs';
import {hash} from '../backend/security.mjs';

test('bundle approval, coverage and split checkout release only the paid aggregate',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'loom-bundles-'));
  const db=await openDb({DATA_DIR:dir});
  const [first,second,buyer]=[1,2,3].map(n=>bs58.encode(Buffer.alloc(32,n)));
  const objects=new Map();
  for(const [owner,label] of [[first,'private east'],[second,'private west']]){
    const id=randomUUID(),salt=randomUUID();
    const content=JSON.stringify(Array.from({length:5},()=>({region:label})));
    objects.set(id,{salt,content});
    await db.query('INSERT INTO datasets VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      [id,owner,label,'Other','','','',hash(salt+'\n'+content),id,0,'','draft',1,'{}']);
  }
  let payout;
  const app=express();
  app.use(express.json());
  await installDataBundles(app,{db,approvedHost:true,
    env:{CONFIDENTIAL_RUNTIME:'phala',ENABLE_QUERY_PAYMENTS:'true',SOLANA_RPC_URL:'test',PLATFORM_WALLET:'test'},
    authenticated:(req,res,next)=>{req.wallet=req.get('x-wallet');return req.wallet?next():res.sendStatus(401);},
    storage:{get:async id=>objects.get(id)},
    attestationClient:{getQuote:async()=>({quote:'synthetic'})},
    build:async ({trialContributors})=>{payout=trialContributors;return {message:'payment',simulation:true};},
    verify:async (_signature,message)=>assert.equal(message,'payment'),
  });
  const server=app.listen(0,'127.0.0.1');
  await new Promise(resolve=>server.once('listening',resolve));
  t.after(async()=>{await new Promise(resolve=>server.close(resolve));await db.close();await rm(dir,{recursive:true,force:true});});
  function request(path,wallet,body){
    return fetch('http://127.0.0.1:'+server.address().port+'/api/data-bundles'+path,{
      method:body?'POST':'GET',headers:{'Content-Type':'application/json','x-wallet':wallet},
      body:body?JSON.stringify(body):undefined,
    });
  }
  const datasets=[...objects.keys()];
  const created=await request('',first,{title:'Combined inventory',field:'region',minRecords:10,minCategories:2,price:1000000,
    sources:[{dataset:datasets[0],weight:40},{dataset:datasets[1],weight:60}]});
  assert.equal(created.status,201);
  const path='/'+(await created.json()).id;
  assert.equal((await request(path+'/approve',buyer,{consent:true})).status,409);
  await request(path+'/approve',first,{consent:true});
  assert.equal((await request(path+'/evaluate',first,{})).status,409);
  await request(path+'/approve',second,{consent:true});
  assert.equal((await request(path+'/evaluate',first,{})).status,200);
  const coverage=await (await request(path+'/coverage',buyer)).json();
  assert.equal(coverage.report.covered,true);
  assert.equal(coverage.details,undefined);
  const checkout=await (await request(path+'/checkout',buyer,{version:0,accept:true})).json();
  assert.equal(payout.find(s=>s.owner===first).amount,'280000');
  assert.equal(payout.find(s=>s.owner===second).amount,'420000');
  const order='/orders/'+checkout.id;
  assert.equal((await request(order,buyer)).status,404);
  await request(path+'/withdraw',second,{});
  assert.equal((await request(path+'/coverage',buyer)).status,404);
  assert.equal((await request(order+'/confirm',buyer,{signature:'1'.repeat(88)})).status,200);
  const report=await (await request(order,buyer)).json();
  assert.deepEqual(report.details.groupSizes,[5,5]);
  assert.ok(!JSON.stringify(report).includes('private east'));
  assert.equal((await request(order,first)).status,404);
  assert.equal((await (await request('',buyer)).json())[0].order.id,checkout.id);
});
