import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {test} from 'node:test';
import {randomUUID} from 'node:crypto';
import express from 'express';
import {openDb} from '../backend/db.mjs';
import {installDataRepair} from '../backend/data-repair.mjs';

test('only the licensed buyer can release a thresholded brief to the contributor',async t=>{
  const dir=await mkdtemp('/tmp/loom-data-repair-');
  const db=await openDb({DATA_DIR:dir});
  const dataset=randomUUID();
  const buyer='buyer', contributor='contributor';
  await db.query(`INSERT INTO datasets(id,owner,title,category,description,preview,object_key,commitment,fingerprint,price,license,state,created,analysis)
    VALUES(?,?,'test','General','test','test','test','test','test',1,'test','published',1,'{}')`,[dataset,contributor]);
  await db.query("INSERT INTO licenses(id,buyer,dataset,order_id,terms,created) VALUES(?,?,?,?,'test',1)",
    [randomUUID(),buyer,dataset,randomUUID()]);
  const app=express();
  app.use(express.json());
  await installDataRepair(app,{
    db,env:{ENABLE_DATA_REPAIR:'true',CONFIDENTIAL_RUNTIME:'phala'},protectedRuntime:true,approvedHost:true,
    attestationClient:{},authenticated(req,res,next){req.wallet=req.get('x-wallet');if (!req.wallet) return res.sendStatus(401);next();},
    // The independent sealed-upload tests cover encryption and challenge verification.
    sealedEndpoint(router,{base,authenticated,accept}){router.post(base,authenticated,(req,res)=>accept(req,res,req.body));},
  });
  app.use((error,_req,res,_next)=>res.status(error.name==='ZodError'?400:500).json({error:'Invalid request'}));
  const server=app.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(async()=>{await new Promise(resolve=>server.close(resolve));await db.close();await rm(dir,{recursive:true,force:true});});
  async function call(path='',wallet=buyer,body,method=body?'POST':'GET'){
    const response=await fetch(`http://127.0.0.1:${server.address().port}/api/data-repair${path}`,{
      method,headers:{'content-type':'application/json','x-wallet':wallet},body:body&&JSON.stringify(body),
    });
    return {status:response.status,data:response.status===204?null:await response.json()};
  }
  const cases=Array.from({length:6},(_,i)=>({
    id:'private-example-'+i,
    expected:{currency:'USD',totalCents:123456,invoiceDate:'2026-12-11'},
    observed:{totalCents:i<5?123456:1,invoiceDate:'2026-12-11'},
  }));
  const body={dataset,consent:true,cases};
  assert.equal((await call('/status')).data.enabled,true);
  assert.equal((await call('','outsider',body)).status,404);
  assert.equal((await call('',buyer,{...body,cases:cases.map(()=>cases[0])})).status,400);
  const low=cases.map((row,i)=>i<4?row:{...row,observed:{...row.observed,currency:'USD'}});
  assert.equal((await call('',buyer,{...body,cases:low})).status,422);
  const draft=await call('',buyer,body);
  assert.equal(draft.status,201);
  const path='/'+draft.data.id;
  assert.equal((await call('',buyer,body)).status,409);
  assert.equal((await call(path,contributor)).status,404);
  assert.deepEqual((await call('/inbox',contributor)).data,[]);
  await db.query('INSERT INTO consent_state (dataset,paused,changed) VALUES(?,1,1)',[dataset]);
  assert.equal((await call(path+'/release',buyer,{consent:true})).status,409);
  await db.query('DELETE FROM consent_state WHERE dataset=?',[dataset]);
  assert.equal((await call(path+'/release',contributor,{consent:true})).status,404);
  const results=await Promise.all([call(path+'/release',buyer,{consent:true}),call(path+'/release',buyer,{consent:true})]);
  assert.ok(results.every(result=>result.data.state==='released'));
  const brief=(await call('/inbox',contributor)).data[0];
  assert.deepEqual(brief.patterns,[{field:'currency',kind:'missing',frequency:'5–9',request:'Add labeled examples where currency code is present but difficult to extract.'}]);
  assert.doesNotMatch(JSON.stringify(brief),/private-example|123456|2026-12-11|USD|"buyer"/);
  assert.equal((await call(path,buyer,undefined,'DELETE')).status,404);
  assert.equal((await call(path,'outsider')).status,404);
});
