import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {test} from 'node:test';
import bs58 from 'bs58';
import express from 'express';
import {openDb} from '../backend/db.mjs';
import {installWhatIfInference} from '../backend/what-if-inference.mjs';

test('tests approved changes independently and releases only fixed guidance to the supplier',async t=>{
 const dir=await mkdtemp('/tmp/loom-what-if-'),db=await openDb({DATA_DIR:dir});
 const [reviewer,supplier,outsider,otherSupplier]=[1,2,3,4].map(n=>bs58.encode(Buffer.alloc(32,n)));
 const app=express();app.use(express.json());
 const objects=new Map(),inputs=[];
 const env={CONFIDENTIAL_RUNTIME:'phala',CONFIDENTIAL_READY:'true',PHALA_STARTUP_RECEIPT:'ready',PHALA_AI_API_KEY:'fixture',PHALA_MODEL:'approved-model'};
 await installWhatIfInference(app,{
  db,env,protectedRuntime:true,
  authenticated:(req,_res,next)=>{req.wallet=req.get('x-wallet');next();},
  storage:{put:async(id,data)=>objects.set(id,data),get:async id=>objects.get(id),remove:async id=>objects.delete(id)},
  infer:async({messages})=>{
   const {supplierEvidence}=JSON.parse(messages[1].content);
   inputs.push(supplierEvidence);
   return {answer:supplierEvidence.complianceCertificate?'clear':'review',
    evidence:{provider:'phala',receiptId:inputs.length<=3?String(inputs.length):'duplicate',verifiedAt:'fixture'}};
  },
 });
 const server=app.listen(0,'127.0.0.1');await once(server,'listening');
 t.after(async()=>{await new Promise(resolve=>server.close(resolve));await db.close();await rm(dir,{recursive:true,force:true});});
 const req=async(path,user,body)=>{
  const response=await fetch('http://127.0.0.1:'+server.address().port+'/api/what-if-inference'+path,
   {method:body?'POST':'GET',headers:{'content-type':'application/json','x-wallet':user},body:body&&JSON.stringify(body)});
  return {status:response.status,data:await response.json()};
 };
 const facts={complianceCertificate:false,insuranceEvidence:false,businessRegistration:false};
 const policy='Private supplier policy requires a compliance certificate to clear review.';
 const payload={supplier,version:'2026.1',policy,facts,changes:['insuranceEvidence','complianceCertificate'],consent:true};
 env.PHALA_STARTUP_RECEIPT='';assert.equal((await req('',reviewer,payload)).status,503);
 env.PHALA_STARTUP_RECEIPT='ready';
 const initial=await req('',reviewer,payload);assert.equal(initial.status,201);
 const path='/'+initial.data.id;
 assert.equal((await req(path,outsider)).status,404);
 assert.equal((await req(path+'/run',reviewer,{consent:true})).status,404);
 const [first,second]=await Promise.all([req(path+'/run',supplier,{consent:true}),req(path+'/run',supplier,{consent:true})]);
 const complete=[first,second].find(response=>response.data.state==='complete');
 assert.equal(complete.data.result.guidance,'Provide a valid compliance certificate.');
 assert.equal(complete.data.result.receipt.runs.length,3);
 assert.doesNotMatch(JSON.stringify(complete.data),/requires a compliance certificate|insuranceEvidence/);
 assert.equal((await req(path,reviewer)).data.result,undefined);
 assert.deepEqual(inputs,[facts,{...facts,insuranceEvidence:true},{...facts,complianceCertificate:true}]);
 assert.equal((await req(path+'/run',supplier,{consent:true})).data.state,'complete');
 const newer=await req('',reviewer,{...payload,version:'2026.2'});
 assert.equal((await req('/'+newer.data.id+'/run',supplier,{consent:true})).status,429);
 const failed=await req('',reviewer,{...payload,supplier:otherSupplier});
 assert.equal((await req('/'+failed.data.id+'/run',otherSupplier,{consent:true})).status,422);
 assert.equal((await req('/'+failed.data.id,otherSupplier)).data.result,undefined);
});
