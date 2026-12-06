import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {test} from 'node:test';
import express from 'express';
import {compareSwap,installDataSwaps} from '../backend/data-swaps.mjs';
import {openDb} from '../backend/db.mjs';
import {hash} from '../backend/security.mjs';

test('swap comparison rejects duplicate IDs after normalization',()=>{
  assert.throws(()=>compareSwap([{key:' x '},{key:'x'}],[{key:'y'}],'key'),/distinct/);
});

test('private swap releases only new rows after both participants approve',async t=>{
  const dir=await mkdtemp('/tmp/loom-swap-test-');
  const db=await openDb({DATA_DIR:dir});
  const requester='2D62VWkneJduLzDkKcPUXmJtDxSbn4Ts7bxAkwq5oKSx';
  const partner='GKFXhctEm8VQpejF7QK8hQptQmhS4rkj1hTehrXofoH5';
  const objects=new Map();
  for(const [wallet,prefix] of [[requester,'requester'],[partner,'partner']]){
    const records=[{key:'shared',detail:'overlap is never delivered'},...Array.from({length:5},(_,i)=>({key:prefix+i,detail:'private detail'}))];
    const id=randomUUID(),salt=randomUUID(),content=JSON.stringify(records);
    objects.set(id,{salt,content});
    await db.query('INSERT INTO datasets VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      [id,wallet,prefix,'Imported','description','preview',id,hash(salt+'\n'+content),hash(content),10000,'research-v1','draft',0,'{}']);
  }
  const [datasetA,datasetB]=objects.keys();
  const app=express();
  app.use(express.json());
  await installDataSwaps(app,{
    db,storage:{get:async id=>objects.get(id)},approvedHost:true,env:{CONFIDENTIAL_RUNTIME:'phala'},
    authenticated(req,res,next){req.wallet=req.get('x-wallet');return req.wallet?next():res.sendStatus(401);},
    attestationClient:{getQuote:async bytes=>{assert.equal(bytes.length,64);return {quote:bytes.toString('hex')};}}
  });
  const server=app.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(async()=>{
    await new Promise(resolve=>server.close(resolve));
    await db.close();await rm(dir,{recursive:true,force:true});
  });
  const base='/api/data-swaps';
  const call=(wallet,path,payload)=>fetch('http://127.0.0.1:'+server.address().port+path,{
    headers:{'content-type':'application/json','x-wallet':wallet},
    ...(payload&&{method:'POST',body:JSON.stringify(payload)})
  });
  const proposal={partner,dataset:datasetA,identifier:'key',minForRequester:5,minForPartner:5,days:7,consent:true};
  const consent={consent:true};
  async function join(){
    const invite=await call(requester,base,proposal);
    assert.equal(invite.status,201);
    const {id}=await invite.json();
    const path=base+'/'+id;
    assert.equal((await call(partner,path+'/join',{dataset:datasetB,consent:true})).status,200);
    return path;
  }
  const path=await join();
  assert.equal((await call(requester,path+'/download')).status,404);
  assert.equal((await call(requester,path+'/approve',consent)).status,409);
  assert.equal((await call(requester,path+'/check',consent)).status,200);
  const receipt=await (await call(partner,path+'/receipt')).json();
  assert.equal(receipt.report.requesterThresholdMet,true);
  assert.equal(receipt.report.partnerThresholdMet,true);
  assert.doesNotMatch(JSON.stringify(receipt),/private detail|partner0|requester0/);
  assert.equal((await call('outsider',path+'/receipt')).status,404);
  assert.equal((await call(requester,path+'/approve',consent)).status,200);
  assert.equal((await call(partner,path+'/download')).status,404);
  assert.equal((await call(partner,path+'/approve',consent)).status,200);
  const buyerDownload=await (await call(requester,path+'/download')).json();
  const partnerDownload=await (await call(partner,path+'/download')).json();
  assert.deepEqual(buyerDownload.records.map(row=>row.key),Array.from({length:5},(_,i)=>'partner'+i));
  assert.deepEqual(partnerDownload.records.map(row=>row.key),Array.from({length:5},(_,i)=>'requester'+i));
  assert.equal((await call('outsider',path+'/download')).status,404);
  const repeated=await join();
  assert.equal((await call(partner,repeated+'/check',consent)).status,409);
  await db.query('UPDATE data_swaps SET access_until=? WHERE id=?',[Date.now()-1,path.split('/').at(-1)]);
  assert.equal((await call(requester,path+'/download')).status,404);
});
