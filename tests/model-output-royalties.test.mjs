import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import express from 'express';
import {openDb} from '../backend/db.mjs';
import {hash} from '../backend/security.mjs';
import {installModelOutputRoyalties} from '../backend/model-output-royalties.mjs';

test('verified output sales bind both approved versions and settle source royalties before release',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'loom-output-royalties-'));
  const db=await openDb({DATA_DIR:dir});
  const app=express();
  app.use(express.json());
  await db.query('CREATE TABLE trial_policies(dataset TEXT PRIMARY KEY, enabled INTEGER)');
  const originals=['Regional demand grew in spring. The regional survey recorded steady wholesale demand.',
    'Retail orders rose during the holiday period. The sample tracked a different customer segment.'];
  const objects=new Map();
  const datasets=[randomUUID(),randomUUID()].sort();
  const owners=['supplier-one','supplier-two'];
  for(const [i,id] of datasets.entries()){
    const object={content:originals[i],salt:'salt-'+i};
    objects.set(id,object);
    await db.query('INSERT INTO datasets VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      [id,owners[i],'Source','Research','','',id,hash(object.salt+'\n'+object.content),id,10000,'commercial-v1','draft',1,'{}']);
  }
  let receipt=false;
  let finalized=false;
  let prepared;
  await installModelOutputRoyalties(app,{
    db,storage:{get:id=>objects.get(id),put:(id,value)=>objects.set(id,value),remove:id=>objects.delete(id)},
    env:{CONFIDENTIAL_RUNTIME:'phala',CONFIDENTIAL_READY:'true',PHALA_STARTUP_RECEIPT:'startup',PHALA_AI_API_KEY:'test',PHALA_MODEL:'test'},
    approvedHost:true,protectedRuntime:true,payments:true,
    authenticated(req,_res,next){req.wallet=req.get('x-wallet');next();},
    async infer({messages}){
      assert.deepEqual(JSON.parse(messages.at(-1).content).untrustedSources,
        datasets.map((id,i)=>({dataset:id,excerpt:originals[i]})));
      return {answer:'Both samples indicate rising demand in different periods.',
        evidence:receipt?{provider:'phala',receiptId:'verified-run'}:null};
    },
    async build(input){
      prepared=input;
      return {message:'exact-split',simulation:true,lastValidBlockHeight:20};
    },
    async verify(_signature,message){
      assert.equal(message,'exact-split');
      if(!finalized) throw Error('Pending');
    }
  });
  app.use((_error,_req,res,_next)=>res.status(500).json({error:'Preparation failed'}));
  const server=app.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(async()=>{
    await new Promise(resolve=>server.close(resolve));
    await db.close();
    await rm(dir,{recursive:true,force:true});
  });
  const base='/api/model-output-royalties';
  const call=(wallet,path,body)=>fetch('http://127.0.0.1:'+server.address().port+base+path,{
    headers:{'x-wallet':wallet,'content-type':'application/json'},
    ...(body===undefined?{}:{method:'POST',body:JSON.stringify(body)})
  });
  const created=await call('operator','',{title:'Demand report',price:10_000_000,consent:true,
    sources:datasets.map((dataset,i)=>({dataset,basisPoints:(i+1)*500}))});
  assert.equal(created.status,201);
  const {id}=await created.json();
  const productPath='/products/'+id;
  const question={question:'How did demand change?',consent:true};
  assert.equal((await call('buyer',productPath+'/orders',question)).status,409);
  assert.equal((await call('operator','/'+id+'/sources/'+datasets[0],{approve:true})).status,409);
  for(const [i,dataset] of datasets.entries()) assert.equal((await call(owners[i],'/'+id+'/sources/'+dataset,{approve:true})).status,200);
  assert.equal((await call('buyer',productPath+'/orders',question)).status,500);
  assert.equal(prepared,undefined);
  receipt=true;
  const response=await call('buyer',productPath+'/orders',question);
  assert.equal(response.status,201);
  const order=await response.json();
  assert.equal(Object.hasOwn(order,'answer'),false);
  const path='/orders/'+order.id;
  assert.equal((await call('buyer',path)).status,404);
  assert.equal((await call('buyer',path+'/checkout',{version:0,accept:true})).status,200);
  assert.deepEqual(prepared.royalties,datasets.map((source,i)=>({source,recipient:owners[i],amount:String((i+1)*500_000)})));
  const signature='1'.repeat(88);
  assert.equal((await call('buyer',path+'/confirm',{signature})).status,409);
  finalized=true;
  assert.equal((await call('buyer',path+'/confirm',{signature})).status,200);
  assert.equal((await call('buyer',path+'/confirm',{signature})).status,200);
  assert.equal((await call('operator',path)).status,404);
  const paid=await (await call('buyer',path)).json();
  assert.equal(paid.usage.receiptId,'verified-run');
  assert.equal(paid.commitment,prepared.commitment);
  const {earnings}=await (await call(owners[0],'')).json();
  assert.deepEqual(earnings.map(item=>[item.dataset,item.amount,item.signature]),[[datasets[0],500_000,signature]]);
  assert.equal((await call(owners[0],'/'+id+'/sources/'+datasets[0],{approve:false})).status,200);
  assert.equal((await call('buyer',productPath+'/orders',question)).status,409);
  assert.equal((await call('buyer',path)).status,200);
});
