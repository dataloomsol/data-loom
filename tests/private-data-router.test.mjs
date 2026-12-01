import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {test} from 'node:test';
import express from 'express';
import {openDb} from '../backend/db.mjs';
import {openStorage} from '../backend/storage.mjs';
import {hash} from '../backend/security.mjs';
import {installQueryMarket} from '../backend/query-market.mjs';
import {installPrivateDataRouter} from '../backend/private-data-router.mjs';

test('quotes verified relevant licensed sources and binds checkout to buyer, question, version, and current price',async t=>{
 const dir=await mkdtemp('/tmp/loom-data-router-');
 const env={DATA_DIR:dir,CONFIDENTIAL_RUNTIME:'phala',CONFIDENTIAL_READY:'true',PHALA_STARTUP_RECEIPT:'verified',
  PHALA_AI_API_KEY:'fixture',PHALA_MODEL:'fixture',ENABLE_QUERY_PAYMENTS:'true',SOLANA_RPC_URL:'fixture',
  PLATFORM_WALLET:'GKFXhctEm8VQpejF7QK8hQptQmhS4rkj1hTehrXofoH5'};
 const db=await openDb(env),storage=await openStorage(env);
 const app=express();app.use(express.json());
 const authenticated=(req,res,next)=>{req.wallet=req.get('x-wallet');return req.wallet?next():res.status(401).json({error:'Sign in'});};
 let builds=0,inferred=0,checks=0,verified=true;
 await installQueryMarket(app,{db,storage,env,authenticated,protectedRuntime:true,
  inferConfidential:async()=>{inferred++;return {answer:'The requested safety equipment is listed.'};},
  build:async ({price})=>{builds++;assert.equal(Number(price),40000);return {transaction:'wire',message:'exact',summary:{price:'40000',sellerAmount:'28000',platformAmount:'12000'}};},
 });
 await installPrivateDataRouter(app,{db,storage,env,authenticated,protectedRuntime:true,
  infer:async({messages})=>{
   const {excerpt}=JSON.parse(messages[1].content);
   assert.doesNotMatch(excerpt,/private@example.com/);
   checks++;
   return {answer:excerpt.startsWith('Safety')?'relevant':'insufficient',evidence:{provider:verified?'phala':'other',receiptId:'fixture-'+checks}};
  },
 });
 const server=app.listen(0,'127.0.0.1');await once(server,'listening');
 t.after(async()=>{await new Promise(resolve=>server.close(resolve));await db.close();await rm(dir,{recursive:true,force:true});});
 const buyer='buyer',owner='owner';
 async function addDataset(content,licensed){
  const id=randomUUID(),salt=randomUUID();
  await storage.put(id,{content,salt});
  await db.query('INSERT INTO datasets VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
   [id,owner,'Dataset '+id,'General','','Preview',id,hash(salt+'\n'+content),id,100000,'research-v1','published',Date.now(),'{}']);
  await db.query('INSERT INTO query_policies VALUES(?,?,?,?,?)',[id,owner,1,40000,Date.now()]);
  if(licensed)await db.query('INSERT INTO licenses(id,dataset,buyer,order_id,terms,created) VALUES(?,?,?,?,?,?)',[randomUUID(),id,buyer,randomUUID(),'terms',Date.now()]);
  return id;
 }
 const relevant=await addDataset('Safety equipment is available. Contact private@example.com.',true);
 const irrelevant=await addDataset('Calendar '.repeat(3000),true);
 const unlicensed=await addDataset('Safety data for a different buyer.',false);
 async function req(path,body,wallet=buyer){
  const response=await fetch('http://127.0.0.1:'+server.address().port+'/api'+path,{method:body?'POST':'GET',
   headers:{'content-type':'application/json','x-wallet':wallet},body:body&&JSON.stringify(body)});
  return {status:response.status,data:await response.json()};
 }
 const question='What safety equipment is available?',consent=true;
 const quoteInput={question,sources:[relevant,irrelevant],consent};
 assert.equal((await req('/private-data-router/sources')).data.sources.length,2);
 assert.equal((await req('/private-data-router/quote',{...quoteInput,sources:[relevant,unlicensed]})).status,404);
 assert.equal(checks,0);
 verified=false;assert.equal((await req('/private-data-router/quote',quoteInput)).status,422);verified=true;
 const quote=await req('/private-data-router/quote',quoteInput);
 assert.equal(quote.status,200);
 assert.equal(quote.data.total,'40000');
 assert.deepEqual(quote.data.sources.map(x=>x.id),[relevant]);
 assert.equal(quote.data.skipped[0].status,'inconclusive');
 assert.doesNotMatch(JSON.stringify(quote.data),/private@example\.com|Safety equipment is available/);
 assert.equal(builds,0);
 const order={dataset:relevant,question,consent,routerQuote:quote.data.id};
 for(const [change,wallet] of [[{dataset:irrelevant},buyer],[{question:'Different question?'},buyer],[{},'other']]){
  assert.equal((await req('/query-orders',{...order,...change},wallet)).status,409);
 }
 assert.equal(inferred,0);
 const checkout=await req('/query-orders',order);
 assert.equal(checkout.status,200);assert.equal(checkout.data.answer,undefined);assert.equal(builds,1);
 await db.query('UPDATE query_policies SET price=50000 WHERE dataset=?',[relevant]);
 assert.equal((await req('/query-orders',order)).status,409);
 assert.equal(builds,1);
});
