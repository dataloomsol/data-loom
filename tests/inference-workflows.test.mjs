import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {test} from 'node:test';
import bs58 from 'bs58';
import express from 'express';
import {openDb} from '../backend/db.mjs';
import {installInferenceWorkflows} from '../backend/inference-workflows.mjs';

test('operator approval gates relay; verified schema gates checkout; finalized payment gates release',async t=>{
 const dir=await mkdtemp('/tmp/loom-inference-'),db=await openDb({DATA_DIR:dir});
 const [buyer,first,second,platform]=[1,2,3,4].map(n=>bs58.encode(Buffer.alloc(32,n)));
 const app=express();app.use(express.json());
 const objects=new Map(),inputs=[];
 let builds=0,verified=false,badSchema=false,duplicateReceipt=false;
 const env={CONFIDENTIAL_RUNTIME:'phala',CONFIDENTIAL_READY:'true',PHALA_STARTUP_RECEIPT:'verified',PHALA_AI_API_KEY:'fixture',PHALA_MODEL:'qwen/qwen4-35b-a3b',BLIND_TRIALS_MODELS_READY:'true',ENABLE_QUERY_PAYMENTS:'true',SOLANA_RPC_URL:'fixture',PLATFORM_WALLET:platform};
 await installInferenceWorkflows(app,{
  db,env,protectedRuntime:true,
  authenticated:(req,_res,next)=>{req.wallet=req.get('x-wallet');next()},
  storage:{put:async(id,data)=>objects.set(id,data),get:async id=>objects.get(id),remove:async id=>objects.delete(id)},
  infer:async ({messages})=>{
   inputs.push(JSON.parse(messages.at(-1).content).input);
   const last=messages[0].content.startsWith('Return exactly');
   return {answer:last?(badSchema?'{"invoiceTotal":"wrong"}':'{"invoiceTotal":12}'):'PRIVATE INTERMEDIATE',evidence:{provider:'phala',receiptId:duplicateReceipt?'duplicate':String(inputs.length)}};
  },
  build:async ({commitment,price,seller})=>{
   builds++;
   assert.match(commitment,/^[a-f0-9]{64}$/);assert.equal(price,10000);assert.equal(seller,first);
   return {simulation:true,message:'exact-message',transaction:'unsigned',summary:{}};
  },
  verify:async (_signature,message)=>{assert.equal(message,'exact-message');if(!verified)throw Error('Not finalized')},
 });
 const server=app.listen(0,'127.0.0.1');await once(server,'listening');
 t.after(async()=>{await new Promise(resolve=>server.close(resolve));await db.close();await rm(dir,{recursive:true,force:true})});
 const req=async(path,user,body)=>{
  const response=await fetch('http://127.0.0.1:'+server.address().port+'/api/'+path,{method:body?'POST':'GET',headers:{'content-type':'application/json','x-wallet':user},body:body&&JSON.stringify(body)});
  return {status:response.status,data:await response.json()};
 };
 const base='inference-workflows';
 const initial=await req(base+'/status',buyer);assert.equal(initial.data.relay,true);
 env.PHALA_STARTUP_RECEIPT='';assert.equal((await req(base+'/status',buyer)).data.paid,false);env.PHALA_STARTUP_RECEIPT='verified';
 const [one,two]=initial.data.models;
 const stages=[{owner:first,model:one,instruction:'Extract total.'},{owner:second,model:two,instruction:'Check the total.'}],fields=[{name:'invoiceTotal',type:'number'}];
 const relay=await req(base,buyer,{kind:'relay',price:null,stages,fields});assert.equal(relay.status,201);
 const path=base+'/'+relay.data.id;
 const run={id:randomUUID(),document:'PRIVATE DOCUMENT',consent:true};
 assert.equal((await req(path+'/run',buyer,run)).status,409);
 assert.equal((await req(path+'/approve',platform,{digest:relay.data.digest})).status,404);
 assert.equal((await req(path+'/approve',first,{digest:'0'.repeat(64)})).status,409);
 for(const operator of [first,second])assert.equal((await req(path+'/approve',operator,{digest:relay.data.digest})).status,200);
 const released=await req(path+'/run',buyer,run);
 assert.deepEqual(inputs,['PRIVATE DOCUMENT','PRIVATE INTERMEDIATE']);
 assert.deepEqual(released.data.output,{invoiceTotal:12});
 assert.equal(released.data.evidence.length,2);
 assert.equal(objects.has(run.id),false);
 assert.doesNotMatch(JSON.stringify(released.data),/PRIVATE/);
 assert.equal((await req('inference-runs/'+run.id,first)).status,404);
 assert.equal((await req(path+'/run',buyer,run)).data.state,'released');
 assert.equal(inputs.length,2);
 duplicateReceipt=true;
 assert.equal((await req(path+'/run',buyer,{...run,id:randomUUID()})).status,422);
 duplicateReceipt=false;
 const offer=await req(base,buyer,{kind:'paid',price:10000,stages:[stages[0]],fields});
 await req(base+'/'+offer.data.id+'/approve',first,{digest:offer.data.digest});
 const paidPath=base+'/'+offer.data.id+'/run';
 badSchema=true;
 assert.equal((await req(paidPath,buyer,{...run,id:randomUUID()})).status,422);
 assert.equal(builds,0);
 badSchema=false;
 const id=randomUUID(),prepared=await req(paidPath,buyer,{...run,id});
 assert.equal(prepared.data.state,'prepared');
 assert.equal(prepared.data.output,undefined);
 assert.equal(prepared.data.evidence,undefined);
 assert.equal(prepared.data.checkout.message,undefined);
 assert.equal(builds,1);
 const confirm='inference-runs/'+id+'/confirm',signature=bs58.encode(Buffer.alloc(64,9));
 assert.equal((await req(confirm,buyer,{signature})).status,409);
 verified=true;
 const finalized=await req(confirm,buyer,{signature});
 assert.equal(finalized.data.state,'released');
 assert.deepEqual(finalized.data.output,{invoiceTotal:12});
 assert.equal((await req(confirm,buyer,{signature})).status,200);
});
