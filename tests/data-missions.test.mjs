import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {test} from 'node:test';
import express from 'express';
import {installDataMissions} from '../backend/data-missions.mjs';
import {openDb} from '../backend/db.mjs';
import {hash} from '../backend/security.mjs';

test('a scoped mission shortlists only eligible versions and keeps private rows out of the receipt',async t=>{
  const dir=await mkdtemp('/tmp/loom-missions-');
  const db=await openDb({DATA_DIR:dir});
  t.after(async()=>{await db.close();await rm(dir,{recursive:true,force:true});});
  const objects=new Map();
  async function seed(owner,title,state,price,n){
    const id=randomUUID(),salt=randomUUID();
    const content=JSON.stringify([{key:'shared',kind:'defect'},...Array.from({length:n},(_,i)=>({
      key:'secret-row-'+i,kind:'defect'
    }))]);
    const commitment=hash(salt+'\n'+content);
    objects.set(id,{salt,content});
    await db.query('INSERT INTO datasets VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      [id,owner,title,'Imported','description','preview',id,commitment,hash(content),price,'research-v1',state,0,'{}']);
    return {id,commitment,price};
  }
  const baseline=await seed('buyer','Baseline','draft',0,0);
  const match=await seed('seller','Affordable','published',10000,5);
  const partial=await seed('seller','Partial', 'published',12000,3);
  const expensive=await seed('seller','Expensive','published',30000,6);
  await seed('seller','No seller opt-in','published',10000,7);
  const app=express();
  app.use(express.json());
  const missions=await installDataMissions(app,{
    db,storage:{get:async id=>objects.get(id)},approvedHost:true,env:{CONFIDENTIAL_RUNTIME:'phala',ENABLE_DATA_COMMISSIONS:'true'},payments:true,
    authenticated(req,res,next){req.wallet=req.get('x-wallet');return req.wallet?next():res.sendStatus(401);},
    attestationClient:{getQuote:async bytes=>{assert.equal(bytes.length,64);return {quote:bytes.toString('hex')};}}
  });
  const server=app.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const call=(path,{wallet,key,method='GET',body}={})=>fetch('http://127.0.0.1:'+server.address().port+path,{
    method,headers:{'content-type':'application/json',...(wallet&&{'x-wallet':wallet}),...(key&&{authorization:'Bearer '+key})},
    ...(body&&{body:JSON.stringify(body)})
  });
  const base='/api/data-missions';
  for(const item of [match,partial,expensive]){
    const optIn=await call(base+'/policies/'+item.id,{wallet:'seller',method:'POST',
      body:{idField:'key',categoryField:'kind',allowGapOrders:item===partial,consent:true}});
    assert.equal(optIn.status,200);
  }
  const created=await call(base,{wallet:'buyer',method:'POST',
    body:{baseline:baseline.id,idField:'key',categoryField:'kind',category:'defect',minimum:5,budget:25000,consent:true}});
  assert.equal(created.status,201);
  const {id,key,endpoint}=await created.json();
  assert.equal((await call(endpoint,{key:'0'.repeat(64),method:'POST'})).status,401);
  const run=await call(endpoint,{key,method:'POST'});
  assert.equal(run.status,200);
  const {report}=await run.json();
  assert.deepEqual(report.shortlist.map(item=>item.id),[match.id]);
  assert.deepEqual(report.gaps.map(item=>[item.id,item.missing]),[[partial.id,2]]);
  assert.equal(await missions.prepareGap(db,{mission:id,buyer:'buyer',source:partial.id,price:14000}),null);
  const gap=await missions.prepareGap(db,{mission:id,buyer:'buyer',source:partial.id,price:13000});
  assert.equal(gap.entry.missing,2);
  assert.deepEqual(await missions.gapExclusions(gap,'buyer'),new Set(['shared','secret-row-0','secret-row-1','secret-row-2']));
  await call(base+'/policies/'+partial.id,{wallet:'seller',method:'DELETE'});
  assert.equal(await missions.gapExclusions(gap,'buyer'),null);
  const receipt=await call(base+'/'+id+'/receipt',{wallet:'buyer'});
  assert.equal(receipt.status,200);
  assert.doesNotMatch(await receipt.text(),/secret-row/);
  assert.equal((await call(base+'/'+id+'/receipt',{wallet:'seller'})).status,404);
  assert.equal(await missions.eligible(db,{mission:id,buyer:'buyer',dataset:match}),true);
  assert.equal(await missions.eligible(db,{mission:id,buyer:'seller',dataset:match}),false);
  await call(base+'/policies/'+match.id,{wallet:'seller',method:'DELETE'});
  assert.equal(await missions.eligible(db,{mission:id,buyer:'buyer',dataset:match}),false);
});
