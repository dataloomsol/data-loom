import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {test} from 'node:test';
import express from 'express';
import bs58 from 'bs58';
import {openDb} from '../backend/db.mjs';
import {openStorage} from '../backend/storage.mjs';
import {hash} from '../backend/security.mjs';
import {installSealedRules} from '../backend/sealed-rules.mjs';

test('sealed rule parties submit once and see only a commitment-bound, attested verdict',async t=>{
 const dir=await mkdtemp('/tmp/loom-sealed-rules-');
 const db=await openDb({DATA_DIR:dir}),storage=await openStorage({DATA_DIR:dir});
 const [reviewer,partner,outsider]=[1,2,3].map(number=>bs58.encode(Buffer.alloc(32,number)));
 const app=express();
 app.use(express.json());
 const authenticated=(req,res,next)=>{
  req.wallet=req.get('x-wallet');
  return req.wallet?next():res.sendStatus(401);
 };
 let quoteAvailable=true;
 await installSealedRules(app,{db,storage,authenticated,protectedRuntime:true,
  env:{CONFIDENTIAL_RUNTIME:'phala',CONFIDENTIAL_READY:'true'},
  attestationClient:{getQuote:async data=>quoteAvailable?{quote:'fixture-'+data.toString('hex')}:null},
 });
 app.use((error,_req,res,_next)=>res.status(error.name==='ZodError'?400:500).json({error:'Request failed.'}));
 const server=app.listen(0,'127.0.0.1');
 await once(server,'listening');
 t.after(async()=>{await new Promise(resolve=>server.close(resolve));await db.close();await rm(dir,{recursive:true,force:true});});
 const request=async(path,wallet,body)=>{
  const response=await fetch('http://127.0.0.1:'+server.address().port+'/api/sealed-rules'+path,
   {method:body?'POST':'GET',headers:{'content-type':'application/json',...(wallet?{'x-wallet':wallet}:{})},
    body:body&&JSON.stringify(body)});
  return {response,data:response.headers.get('content-type')?.includes('json')?await response.json():null};
 };

 const rules=[{field:'insured',op:'eq',value:true},{field:'revenue',op:'min',value:150000},{field:'openIncidents',op:'max',value:0}];
 const facts={insured:true,revenue:241130,openIncidents:0};
 const created=await request('',reviewer,{partner,rules,consent:true});
 assert.equal(created.response.status,201);
 const path='/'+created.data.id;
 assert.equal((await request(path)).response.status,401);
 assert.equal((await request(path,outsider)).response.status,404);
 assert.equal((await request(path+'/case',reviewer,{facts,consent:true})).response.status,404);
 assert.equal((await request(path+'/case',partner,{facts,consent:false})).response.status,400);
 assert.equal((await request(path+'/run',reviewer,{consent:true})).response.status,409);
 const submissions=await Promise.all([request(path+'/case',partner,{facts,consent:true}),request(path+'/case',partner,{facts,consent:true})]);
 assert.deepEqual(submissions.map(item=>item.response.status).sort(),[200,409]);
 const committed=(await request(path,partner)).data;
 assert.equal(committed.state,'ready');
 assert.doesNotMatch(JSON.stringify(committed),/revenue|241130|150000/);

 const stored=await db.one('SELECT policy_object,case_object FROM sealed_rule_cases WHERE id=?',[created.data.id]);
 const ciphertext=await readFile(dir+'/'+stored.policy_object+'.bin');
 assert(!ciphertext.includes(Buffer.from('revenue')));
 const original=await storage.get(stored.case_object);
 await storage.put(stored.case_object,{...original,input:{...facts,revenue:0}});
 assert.equal((await request(path+'/run',partner,{consent:true})).response.status,409);
 await storage.put(stored.case_object,original);
 quoteAvailable=false;
 assert.equal((await request(path+'/run',partner,{consent:true})).response.status,503);
 assert.equal((await request(path,reviewer)).data.result,undefined);
 quoteAvailable=true;
 const [a,b]=await Promise.all([request(path+'/run',partner,{consent:true}),request(path+'/run',reviewer,{consent:true})]);
 assert.equal(a.response.status,200);
 assert.equal(a.response.headers.get('cache-control'),'no-store');
 assert.deepEqual(a.data.result,b.data.result);
 const {report,attestation}=a.data.result;
 assert.equal(report.verdict,'approve');
 assert.equal(report.policyCommitment,created.data.policyCommitment);
 assert.equal(report.caseCommitment,committed.caseCommitment);
 assert.equal(attestation.reportData,hash(JSON.stringify(report)));
 assert.equal(attestation.quote.quote,'fixture-'+attestation.reportData);
 assert.doesNotMatch(JSON.stringify(a.data),/revenue|241130|150000/);
 assert.equal((await request(path,outsider)).response.status,404);

 const second=await request('',reviewer,{partner,rules,consent:true});
 const secondPath='/'+second.data.id;
 await request(secondPath+'/case',partner,{facts:{insured:true,revenue:'241130'},consent:true});
 assert.equal((await request(secondPath+'/run',partner,{consent:true})).data.result.report.verdict,'review');
});

test('sealed rules require the approved protected runtime',async t=>{
 const dir=await mkdtemp('/tmp/loom-sealed-rules-gate-'),db=await openDb({DATA_DIR:dir});
 const app=express();
 await installSealedRules(app,{db,env:{CONFIDENTIAL_RUNTIME:'phala',CONFIDENTIAL_READY:'false'},
  protectedRuntime:true,authenticated:(_req,_res,next)=>next(),attestationClient:{getQuote:async()=>{throw Error('should not run');}}});
 const server=app.listen(0,'127.0.0.1');
 await once(server,'listening');
 t.after(async()=>{await new Promise(resolve=>server.close(resolve));await db.close();await rm(dir,{recursive:true,force:true});});
 const url='http://127.0.0.1:'+server.address().port+'/api/sealed-rules';
 assert.equal((await (await fetch(url+'/status')).json()).enabled,false);
 assert.equal((await fetch(url,{method:'POST'})).status,503);
});
