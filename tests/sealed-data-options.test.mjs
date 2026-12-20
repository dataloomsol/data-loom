import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import express from 'express';
import bs58 from 'bs58';
import {openDb} from '../backend/db.mjs';
import {installSealedDataOptions} from '../backend/sealed-data-options.mjs';
import {submitSealed} from '../sealed-upload-client.mjs';

test('a buyer reserves a future delivery, exercises only after sealed coverage, and downloads only after finality',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'loom-options-'));
  const db=await openDb({DATA_DIR:dir});
  const app=express();
  app.use(express.json());
  const [buyer,contributor,outsider]=[1,2,3].map(n=>bs58.encode(Buffer.alloc(32,n)));
  const payments=[];
  const finalized=new Map();
  const objects=new Map();
  await installSealedDataOptions(app,{
    db,storage:{put:(id,value)=>objects.set(id,value),get:id=>objects.get(id),remove:id=>objects.delete(id)},
    enabled:true,payments:true,approvedHost:true,env:{CONFIDENTIAL_RUNTIME:'phala'},
    attestationClient:{getQuote:async bytes=>({quote:bytes.toString('hex')})},
    collateralForQuote:async()=>({}),
    authenticated(req,_res,next){req.wallet=req.get('x-wallet');req.sessionHash=req.wallet;next();},
    async rpc(method){assert.equal(method,'getBlockHeight');return 10;},
    async build(input){
      payments.push(input);
      return {message:input.id,simulation:true,lastValidBlockHeight:20};
    },
    async verify(signature,message){if (finalized.get(signature)!==message) throw Error('Pending or unrelated payment');}
  });
  const server=app.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(async()=>{
    await new Promise(resolve=>server.close(resolve));
    await db.close();
    await rm(dir,{recursive:true,force:true});
  });
  const base='/api/sealed-data-options';
  const call=(wallet,path,body)=>fetch('http://127.0.0.1:'+server.address().port+path,{
    headers:{'x-wallet':wallet,'content-type':'application/json'},
    ...(body===undefined?{}:{method:'POST',body:JSON.stringify(body)})
  });
  const now=Date.now();
  const spec={buyer,title:'Next quarter regional coverage',recordIdField:'id',categoryField:'region',
    quotas:[{category:'West',minimum:2}],fee:2_000_000,price:60_000_000,reserveBy:now+60_000,exerciseBy:now+120_000,accept:true};
  assert.equal((await call(contributor,base,{...spec,reserveBy:now-1000})).status,422);
  const created=await call(contributor,base,spec);
  assert.equal(created.status,201);
  const {id}=await created.json();
  const path=base+'/'+id;
  assert.deepEqual((await (await call(outsider,base)).json()).options,[]);
  const purchase={version:0,accept:true};
  assert.equal((await call(outsider,path+'/reserve/checkout',purchase)).status,409);
  assert.equal((await call(buyer,path+'/exercise/checkout',purchase)).status,409);
  const quote=await (await call(buyer,path+'/reserve/checkout',purchase)).json();
  assert.equal((await (await call(buyer,path+'/reserve/checkout',purchase)).json()).message,quote.message);
  assert.equal(payments.length,1);
  assert.equal(payments[0].price,spec.fee);
  const reserveSignature='1'.repeat(88);
  const exerciseSignature='2'.repeat(88);
  assert.equal((await call(buyer,path+'/reserve/confirm',{signature:reserveSignature})).status,409);
  finalized.set(reserveSignature,quote.message);
  assert.equal((await (await call(buyer,path+'/reserve/confirm',{signature:reserveSignature})).json()).state,'reserved');

  const pins=Object.fromEntries(['mrTd','mrConfigId','rtMr0','rtMr1','rtMr2','rtMr3'].map(key=>[key,Buffer.alloc(48)]));
  const expected=Object.fromEntries(Object.entries(pins).map(([key,value])=>[key,value.toString('hex')]));
  const submit=(records,wallet=contributor)=>submitSealed(async(url,body)=>{
    assert.equal(Object.hasOwn(body,'records'),false);
    return (await call(wallet,url,body)).json();
  },wallet,expected,{id,records},{
    base:base+'/delivery',purpose:'dataloom-data-option-delivery-xwing-v1',
    verifyQuote:bytes=>({status:'UpToDate',advisory_ids:[],report:{asTd10:()=>({reportData:bytes,...pins})}})
  });
  const first={id:'A',region:'West'};
  const records=[first,{id:'B',region:'West'}];
  assert.equal((await submit([first,first])).report.passed,false);
  assert.equal((await submit(records,outsider)).error,'This option no longer allows that action.');
  assert.equal((await call(buyer,path+'/exercise/checkout',purchase)).status,409);
  const qualified=await submit(records);
  assert.equal(qualified.report.passed,true);
  assert.equal(Object.hasOwn(qualified,'records'),false);
  assert.equal((await call(buyer,path+'/download')).status,404);

  const exercise=await (await call(buyer,path+'/exercise/checkout',purchase)).json();
  assert.notEqual(exercise.message,quote.message);
  assert.equal(payments[1].price,spec.price);
  assert.equal((await call(buyer,path+'/exercise/confirm',{signature:reserveSignature})).status,409);
  finalized.set(exerciseSignature,exercise.message);
  assert.equal((await (await call(buyer,path+'/exercise/confirm',{signature:exerciseSignature})).json()).state,'licensed');
  assert.equal((await call(outsider,path+'/download')).status,404);
  const download=await (await call(buyer,path+'/download')).json();
  assert.equal(download.commitment,qualified.commitment);
  assert.deepEqual(download.records,records);
});
