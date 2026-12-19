import assert from 'node:assert/strict';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {test} from 'node:test';
import bs58 from 'bs58';
import express from 'express';
import {openDb} from '../backend/db.mjs';
import {installDataSubscriptions} from '../backend/data-subscriptions.mjs';
import {hash} from '../backend/security.mjs';

for(const refresh of [false,true]) test(refresh?'refresh grants bind projected snapshots and enforce release cadence':'only accepted, passing releases are downloadable by the licensed buyer',async t=>{
  const dir=await mkdtemp('/tmp/loom-subscriptions-');
  const db=await openDb({DATA_DIR:dir});
  const app=express();
  app.use(express.json());
  const root=randomUUID(),pass=randomUUID(),fail=randomUUID(),next=randomUUID();
  const owner=bs58.encode(Buffer.alloc(32,1)),buyer=bs58.encode(Buffer.alloc(32,2));
  const other=bs58.encode(Buffer.alloc(32,3)),salt='test-salt';
  const records=new Map([[pass,[{time:new Date().toISOString(),qty:5,sku:'A',secret:'private'}]],[next,[{time:new Date().toISOString(),qty:6,sku:'A'}]],
    [fail,[{time:'2020-01-01T00:00:00Z',qty:'bad'}]]]);
  const rootCommitment=hash('root');
  for(const id of [root,pass,fail,next]){
    const commitment=id===root?rootCommitment:hash(salt+'\n'+JSON.stringify(records.get(id)));
    const analysis=id===root?{}:{lineage:{parentId:root,parentCommitment:rootCommitment}};
    await db.query('INSERT INTO datasets VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      [id,owner,'Dataset','Research','','Preview',id,commitment,id,10000,'research-v1','draft',1,JSON.stringify(analysis)]);
  }
  await db.query('INSERT INTO licenses VALUES(?,?,?,?,?,?)',[randomUUID(),buyer,root,randomUUID(),'Root license terms',1]);
  await installDataSubscriptions(app,{
    db,env:{CONFIDENTIAL_READY:'true'},protectedRuntime:true,payments:true,
    storage:{get:async id=>({salt,content:JSON.stringify(records.get(id))})},
    attestationClient:{getQuote:async bytes=>({quote:bytes.toString('hex')})},
    authenticated:(req,res,next)=>{req.wallet=req.get('x-wallet');return req.wallet?next():res.sendStatus(401);}
  });
  const server=app.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(async()=>{
    await new Promise(resolve=>server.close(resolve));
    await db.close();
    await rm(dir,{recursive:true,force:true});
  });
  const base='http://127.0.0.1:'+server.address().port+'/api/data-subscriptions';
  const get=(path,wallet)=>fetch(base+path,{headers:{'x-wallet':wallet}});
  const post=(path,wallet,body)=>fetch(base+path,{method:'POST',
    headers:{'x-wallet':wallet,'content-type':'application/json'},body:JSON.stringify(body)});
  const criteria={minRows:1,timestampField:'time',maxAgeHours:24,fields:[{name:'qty',type:'number'},...(refresh?[{name:'sku',type:'string'}]:[])],...(refresh?{refresh:{intervalHours:1,retentionDays:1}}:{})};
  const offer={root,criteria,buyer,expires:Date.now()+60000,consent:true};
  assert.equal((await post('',owner,{...offer,buyer:other})).status,403);
  const created=await post('',owner,offer);
  assert.equal(created.status,201);
  const path='/'+(await created.json()).id;
  const release=version=>post(path+'/releases',owner,{version,consent:true});
  assert.equal((await release(pass)).status,409);
  assert.equal((await post(path+'/accept',other,{consent:true})).status,409);
  assert.equal((await post(path+'/accept',buyer,{consent:true})).status,200);
  const rejected=await release(fail);
  assert.equal(rejected.status,201);
  assert.deepEqual((await rejected.json()).report.checks,{jsonRows:true,coverage:true,freshness:false,schema:false});
  assert.equal((await db.one('SELECT state FROM datasets WHERE id=?',[fail])).state,'subscription');
  const released=await release(pass);
  assert.equal(released.status,201);
  const proof=await released.json();
  assert.equal(proof.report.passed,true);
  assert.equal(proof.attestation.reportData,hash(JSON.stringify(proof.report)));
  assert.deepEqual(await (await release(pass)).json(),proof);
  const download=version=>path+'/releases/'+version+'/download';
  assert.equal((await get(download(fail),buyer)).status,404);
  assert.equal((await get(download(pass),other)).status,403);
  const response=await get(download(pass),buyer);
  assert.equal(response.status,200);
  if(refresh){
    const snapshot=await response.json();
    assert.deepEqual(JSON.parse(snapshot.content),[{qty:5,sku:'A'}]);
    assert.equal(hash(snapshot.content),proof.report.snapshot.digest);
    assert.equal(proof.report.snapshot.availableUntil,offer.expires);
    assert.equal((await release(next)).status,409);
  }
  const buyerReport=await (await get(path+'/releases',buyer)).json();
  assert.deepEqual(buyerReport.releases.map(r=>r.version),[pass]);
  if(refresh){
    const bountyPath=path+'/correction-bounties';
    const issue={original:pass,keyField:'sku',key:'A',field:'qty',expected:6,price:1000000};
    assert.equal((await post(bountyPath,other,issue)).status,409);
    const posted=await post(bountyPath,buyer,issue);
    assert.equal(posted.status,201);
    const bounty=bountyPath+'/'+(await posted.json()).id;
    assert.equal((await post(bounty+'/checkout',buyer,{version:0,accept:true})).status,409);
    await db.query('UPDATE private_subscription_releases SET created=? WHERE version=?',[Date.now()-3600001,pass]);
    assert.equal((await release(next)).status,201);
    assert.equal((await post(bounty+'/verify',buyer,{corrected:next})).status,409);
    const verification=await post(bounty+'/verify',owner,{corrected:next});
    assert.equal(verification.status,200);
    const receipt=await verification.json();
    assert.equal(receipt.report.originalDigest,proof.report.snapshot.digest);
    assert.equal(receipt.attestation.reportData,hash(JSON.stringify(receipt.report)));
  }
  await db.query('INSERT INTO consent_state VALUES(?,?,?)',[pass,1,Date.now()]);
  assert.equal((await get(download(pass),buyer)).status,404);
  assert.equal((await (await get(path+'/releases',buyer)).json()).releases.find(r=>r.version===pass).download,null);
  await db.query('DELETE FROM consent_state WHERE dataset=?',[pass]);
  assert.equal((await post(path+'/stop',buyer,{})).status,204);
  assert.equal((await get(download(pass),buyer)).status,403);
});
