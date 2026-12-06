import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {test} from 'node:test';
import express from 'express';
import {installDataAblation,measureAblation} from '../backend/data-ablation.mjs';
import {openDb} from '../backend/db.mjs';
import {hash} from '../backend/security.mjs';

test('ablation rejects tokenized overlap between training and holdout',() => {
  assert.throws(() => measureAblation(
    [{prompt:'Apple, orchard!',expectedAnswer:'fruit'}],
    [[{text:'APPLE ORCHARD',label:'fruit'}]]
  ),/holdout/);
});

test('ablation releases attested differences to the buyer after all version owners approve',async t => {
  const directory = await mkdtemp('/tmp/loom-ablation-test-');
  const db = await openDb({DATA_DIR:directory});
  const app = express();
  app.use(express.json());
  const benchmarkOwner = 'benchmark-owner', firstOwner = 'first-owner', secondOwner = 'second-owner';
  const buyer = '11111111111111111111111111111111';
  const examples = [
    Array.from({length:10},(_,i) => ({prompt:`secret winter apple ${i}`,expectedAnswer:'fruit'})),
    [{text:'apple winter orchard',label:'fruit'},{text:'car seat',label:'vehicle'}],
    [{text:'apple driveway',label:'vehicle'},{text:'plum basket',label:'fruit'}]
  ];
  const objects = new Map();
  for (const [index,owner] of [benchmarkOwner,firstOwner,secondOwner].entries()) {
    const id = randomUUID(), salt = randomUUID(), content = JSON.stringify(examples[index]);
    objects.set(id,{salt,content});
    await db.query('INSERT INTO datasets VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      [id,owner,'name','category','','',id,hash(salt+'\n'+content),hash(content),0,'research-v1','private',0,'']);
  }
  const [benchmark,...sources] = objects.keys();
  let quoteCount = 0;
  let revokeDuringQuote = false;
  let id;
  await installDataAblation(app,{
    db,storage:{get:async id => objects.get(id)},
    env:{CONFIDENTIAL_RUNTIME:'phala',CONFIDENTIAL_READY:'true'},
    authenticated:(req,res,next) => {
      req.wallet = req.get('x-wallet');
      return req.wallet ? next() : res.sendStatus(401);
    },
    attestationClient:{getQuote:async digest => {
      quoteCount++;
      if (revokeDuringQuote) await db.query('DELETE FROM ablation_permissions WHERE study=? AND dataset=?',[id,sources[1]]);
      return {quote:digest.toString('hex')};
    }}
  });
  const server = app.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await db.close();
    await rm(directory,{recursive:true,force:true});
  });
  const base = 'http://127.0.0.1:'+server.address().port+'/api/data-ablation/studies';
  const post = (path,wallet,body) => fetch(base+path,{method:'POST',
    headers:{'content-type':'application/json',...(wallet && {'x-wallet':wallet})},body:JSON.stringify(body)});
  const created = await post('',buyer,{benchmark,sources});
  assert.equal(created.status,201);
  ({id} = await created.json());
  const run = wallet => post('/'+id+'/run',wallet,{});
  const grant = (dataset,role,owner) => post('/'+id+'/permission',owner,{dataset,role,buyer,approve:true});
  assert.equal((await run(null)).status,401);
  assert.equal((await run(buyer)).status,409);
  assert.equal((await grant(benchmark,'training',benchmarkOwner)).status,404);
  assert.equal((await grant(benchmark,'benchmark',firstOwner)).status,404);
  assert.equal((await grant(benchmark,'benchmark',benchmarkOwner)).status,204);
  assert.equal((await grant(sources[0],'training',firstOwner)).status,204);
  assert.equal((await grant(sources[1],'training',secondOwner)).status,204);
  revokeDuringQuote = true;
  assert.equal((await run(buyer)).status,409);
  revokeDuringQuote = false;
  assert.equal((await grant(sources[1],'training',secondOwner)).status,204);
  const response = await run(buyer);
  assert.equal(response.status,201);
  const document = await response.json();
  assert.deepEqual(document.report.differences.map(row => row.accuracyDeltaPoints),[100,0]);
  assert.equal(document.attestation.quote.quote,hash(JSON.stringify(document.report)));
  assert.doesNotMatch(JSON.stringify(document),/secret winter|apple driveway|expectedAnswer/);
  assert.equal((await run(firstOwner)).status,404);
  assert.deepEqual(await (await run(buyer)).json(),document);
  assert.equal(quoteCount,2);
  const duplicate = await post('',buyer,{benchmark,sources});
  assert.equal(duplicate.status,201);
  ({id} = await duplicate.json());
  assert.equal((await grant(benchmark,'benchmark',benchmarkOwner)).status,204);
  assert.equal((await grant(sources[0],'training',firstOwner)).status,204);
  assert.equal((await grant(sources[1],'training',secondOwner)).status,204);
  assert.equal((await run(buyer)).status,409);
  assert.equal(quoteCount,2);
});

test('a bonus fixes the comparison before evaluation and pays only against the qualifying report', async t=>{
  const directory=await mkdtemp('/tmp/loom-bonus-test-');
  const db=await openDb({DATA_DIR:directory});
  const app=express();
  app.use(express.json());
  const buyer='buyer', contributor='contributor';
  const objects=new Map();
  const examples=[
    [buyer,Array.from({length:10},(_,i)=>({prompt:`private winter apple ${i}`,expectedAnswer:'fruit'}))],
    [buyer,[{text:'apple driveway',label:'vehicle'},{text:'plum basket',label:'fruit'}]],
    [contributor,[{text:'apple winter orchard',label:'fruit'},{text:'car seat',label:'vehicle'}]]
  ];
  for(const [owner,example] of examples){
    const id=randomUUID(), salt=randomUUID(), content=JSON.stringify(example);
    objects.set(id,{salt,content});
    await db.query('INSERT INTO datasets VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      [id,owner,'name','category','','',id,hash(salt+'\n'+content),hash(content),10000,'research-v1','draft',0,'{}']);
  }
  let finalized=false;
  let payments=0;
  let reportDigest;
  await installDataAblation(app,{
    db,storage:{get:async id=>objects.get(id)},payments:true,
    env:{CONFIDENTIAL_RUNTIME:'phala',CONFIDENTIAL_READY:'true'},
    authenticated(req,_res,next){req.wallet=req.get('x-wallet');next();},
    attestationClient:{getQuote:async digest=>({quote:digest.toString('hex')})},
    bonusPayment:{
      async build({buyer:payer,seller,price,commitment}){
        payments++;
        assert.equal(payer,buyer);assert.equal(seller,contributor);
        assert.equal(price,1000000);assert.equal(commitment,reportDigest);
        return {message:'exact-payment',simulation:true};
      },
      async verify(_signature,message){assert.equal(message,'exact-payment');if(!finalized)throw Error('Pending');}
    }
  });
  const server=app.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(async()=>{
    await new Promise(resolve=>server.close(resolve));
    await db.close();await rm(directory,{recursive:true,force:true});
  });
  const origin='http://127.0.0.1:'+server.address().port;
  const post=(path,wallet,body)=>fetch(origin+path,{method:'POST',
    headers:{'content-type':'application/json','x-wallet':wallet},body:JSON.stringify(body)});
  const [benchmark,baseline,candidate]=objects.keys();
  const proposal=await post('/api/improvement-bonuses',buyer,{benchmark,baseline,candidate,threshold:20,price:1000000,consent:true});
  assert.equal(proposal.status,201);
  const {study}=await proposal.json();
  const path='/api/improvement-bonuses/'+study;
  const run=()=>post('/api/data-ablation/studies/'+study+'/run',buyer,{});
  const checkout=()=>post(path+'/checkout',buyer,{accept:true,version:0});
  assert.equal((await run()).status,409);
  assert.equal((await checkout()).status,409);
  assert.equal((await post(path+'/accept',buyer,{consent:true})).status,409);
  assert.equal((await post(path+'/accept',contributor,{consent:true})).status,200);
  const result=await run();
  assert.equal(result.status,201);
  const document=await result.json();
  reportDigest=document.attestation.reportData;
  assert.equal(document.report.differences.find(row=>row.dataset===candidate).accuracyDeltaPoints,100);
  assert.equal((await checkout()).status,200);
  assert.equal((await checkout()).status,200);
  assert.equal(payments,1);
  const signature='1'.repeat(88);
  assert.equal((await post(path+'/confirm',buyer,{signature})).status,409);
  finalized=true;
  const paid=await post(path+'/confirm',buyer,{signature});
  assert.equal(paid.status,200);
  assert.equal((await paid.json()).signature,signature);
});
