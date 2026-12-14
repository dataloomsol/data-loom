import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import express from 'express';
import bs58 from 'bs58';
import { openDb } from '../backend/db.mjs';
import { installBakeOffs } from '../backend/bake-offs.mjs';

test('comparison stays private until the sponsor publishes aggregate rankings', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-bake-'));
  const db = await openDb({DATA_DIR:dir});
  const wallet = n => bs58.encode(Buffer.alloc(32,n));
  const [sponsor, first, second, third] = [1,2,3,4].map(wallet);
  const dataset = randomUUID();
  const objects = new Map([[dataset,{content:'hidden benchmark'}]]);
  await db.query('CREATE TABLE trial_policies (dataset TEXT PRIMARY KEY, enabled INTEGER)');
  await db.query('INSERT INTO trial_policies VALUES (?,1)',[dataset]);
  await db.query('INSERT INTO datasets VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    [dataset,sponsor,'Benchmark','Coding','','','','commitment','fingerprint',0,'research-v1','draft',1,'{}']);
  const app=express();
  app.use(express.json());
  app.use((req,_res,next)=>{req.wallet=req.get('x-wallet');next()});
  let time=0, lowerScore=false;
  const {tick}=await installBakeOffs(app,{
    qualityOptions:{schedule:false,now:()=>time},
    verify:async (_signature,message)=>assert.equal(message,"test"),
    build:async ({price})=>({simulation:true,price,message:"test"}),
    db, models:['test-model','strong-model'], env:{},
    authenticated:(req,res,next)=>req.wallet?next():res.sendStatus(401),
    storage:{get:async id=>objects.get(id),put:async(id,value)=>objects.set(id,value),remove:async id=>objects.delete(id)},
    parseBenchmark: content => {assert.equal(content,'hidden benchmark');return [1,2,3,4,5]},
    evaluateBenchmark:async ({benchmarkPrompt,beforeCase,models})=>{
      await beforeCase();
      return {models:[{correct:!lowerScore&&(benchmarkPrompt==='vendor private instructions'||models[0]==='strong-model')?5:4,total:5,
        averageLatencyMs:123,reportedCostUsd:0.1,receipts:Array(5).fill({})}]};
    },
  });
  const server=app.listen(0,'127.0.0.1');
  await new Promise(resolve=>server.once('listening',resolve));
  t.after(async()=>{
    await new Promise(resolve=>server.close(resolve));
    await db.close();
    await rm(dir,{recursive:true,force:true});
  });
  async function request(path, actor, body) {
    return fetch('http://127.0.0.1:'+server.address().port+'/api/bake-offs'+path,{
      method:body?'POST':'GET',
      headers:{...(actor?{'x-wallet':actor}:{}),'Content-Type':'application/json'},
      body:body?JSON.stringify(body):undefined,
    });
  }
  const created=await request('',sponsor,{dataset,title:'Test benchmark',vendors:[first,second]});
  assert.equal(created.status,201);
  const {id}=await created.json();
  const path='/'+id;
  assert.equal((await request(path)).status,404);
  assert.equal((await request(path+'/publication',sponsor,{published:true})).status,409);
  for (const [actor,label,prompt] of [[first,'Candidate A','vendor private instructions'],[second,'Candidate B','']]) {
    const entry=await request(path+'/entries',actor,{label,model:'test-model',prompt,consentToPublish:true});
    assert.equal(entry.status,201);
    const result=await request(path+'/evaluate/'+(await entry.json()).id,sponsor,{});
    assert.equal(result.status,202);
  }
  for(let i=0;i<50;i++){
    if((await (await request(path,sponsor)).json()).rankings.length===2)break;
    await new Promise(resolve=>setTimeout(resolve,10));
  }
  const vendor=await (await request(path,first)).json();
  assert.equal(vendor.own.correct,5);
  assert.equal(vendor.rankings,undefined);
  assert.equal(vendor.entries,undefined);
  assert.equal((await request(path+'/publication',first,{published:true})).status,404);
  assert.equal((await request(path+'/publication',sponsor,{published:true})).status,200);
  const publicResult=await (await request(path)).json();
  assert.deepEqual(publicResult.rankings.map(row=>row.label),['Candidate A','Candidate B']);
  assert.equal(publicResult.entries,undefined);
  assert.ok(!JSON.stringify(publicResult).includes('vendor private instructions'));
  assert.equal((await request(path+'/publication',sponsor,{published:false})).status,200);
  assert.equal((await request(path)).status,404);

  await db.query('UPDATE bake_offs SET day=day-1 WHERE id=?',[id]);
  const bidding=await request('',sponsor,{dataset,title:'Model bids',vendors:[first,second,third],minAccuracyPercent:100});
  assert.equal(bidding.status,201);
  const bidPath='/'+(await bidding.json()).id;
  for (const [actor,label,model,priceMicros] of [
    [first,'Lower price','strong-model',2000000],
    [second,'Below threshold','test-model',1000000],
    [third,'Higher price','strong-model',3000000],
  ]) {
    const entry=await request(bidPath+'/entries',actor,{label,model,priceMicros,consentToPublish:false});
    assert.equal(entry.status,201);
    assert.equal((await request(bidPath+'/evaluate/'+(await entry.json()).id,sponsor,{})).status,202);
  }
  let comparison;
  for(let i=0;i<50;i++){
    comparison=await (await request(bidPath,sponsor)).json();
    if(comparison.entries.every(row=>row.state==='complete'))break;
    await new Promise(resolve=>setTimeout(resolve,10));
  }
  assert.deepEqual(comparison.bidding.qualified.map(row=>row.priceMicros),[2000000,3000000]);
  assert.equal(comparison.entries.find(row=>row.vendor===second).qualified,false);
  const bidder=await (await request(bidPath,first)).json();
  assert.equal(bidder.own.priceMicros,2000000);
  assert.equal(bidder.entries,undefined);
  assert.equal(bidder.bidding.qualified,undefined);
  assert.equal((await request(bidPath+'/publication',sponsor,{published:true})).status,409);
  assert.equal((await request(bidPath)).status,404);

  const qualifiedEntry=comparison.entries.find(row=>row.vendor===first);
  const proposed=await request('/../sustained-quality',sponsor,
    {campaign:bidPath.slice(1),entry:qualifiedEntry.id,minimum:100,price:5000000,cadence:1,rounds:4});
  assert.equal(proposed.status,201);
  const agreement='/../sustained-quality/'+(await proposed.json()).id;
  assert.equal((await request(agreement+'/accept',second,{consent:true})).status,409);
  assert.equal((await request(agreement+'/accept',first,{consent:true})).status,200);
  const qualityPath='/../sustained-quality/campaign'+bidPath;
  await tick();
  assert.deepEqual((await (await request(qualityPath,sponsor)).json())[0].runs,[]);
  time+=86400000;
  await Promise.all([tick(),tick()]);
  const firstRound=(await (await request(qualityPath,sponsor)).json())[0].runs;
  assert.equal(firstRound.length,1);
  assert.equal(firstRound[0].state,'passed');
  assert.equal(firstRound[0].qualified,false);
  assert.equal((await request(agreement+'/runs/'+firstRound[0].id+'/checkout',sponsor,{version:0,accept:true})).status,409);
  lowerScore=true;
  time+=86400000;
  await tick();
  lowerScore=false;
  time+=86400000;
  await tick();
  time+=86400000;
  await tick();
  const finished=(await (await request(qualityPath,first)).json())[0];
  assert.equal(finished.state,'complete');
  assert.deepEqual(finished.runs.map(r=>[r.state,r.qualified]),[
    ['passed',false],['below-floor',false],['passed',false],['passed',true],
  ]);
  const checkout=agreement+'/runs/'+finished.runs[3].id+'/checkout';
  assert.equal((await request(checkout,first,{version:0,accept:true})).status,409);
  assert.equal((await (await request(checkout,sponsor,{version:0,accept:true})).json()).price,5000000);
  const confirm=agreement+'/runs/'+finished.runs[3].id+'/confirm';
  assert.equal((await request(confirm,sponsor,{signature:'1'.repeat(88)})).status,200);
  assert.equal((await request(confirm,sponsor,{signature:'2'.repeat(88)})).status,409);
  assert.deepEqual(await (await request(qualityPath,second)).json(),[]);
});
