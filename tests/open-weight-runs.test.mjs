import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import express from 'express';
import {openDb} from '../backend/db.mjs';
import {hash} from '../backend/security.mjs';
import {TRIAL_MODELS} from '../backend/blind-trials.mjs';
import {installOpenWeightRuns} from '../backend/open-weight-runs.mjs';

test('open-weight runs need a current license, contributor approval and a verified receipt',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'loom-open-weight-'));
  const db=await openDb({DATA_DIR:dir});
  const dataset=randomUUID();
  const content='Quarterly sales increased in the regional wholesale sample.';
  const objects=new Map([[dataset,{content,salt:'seed'}]]);
  let verified=false;
  const commitment=hash('seed\n'+content);
  await db.query('CREATE TABLE trial_policies(dataset TEXT,enabled INTEGER)');
  await db.query('INSERT INTO datasets VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    [dataset,'owner','Source','Research','','',dataset,commitment,dataset,10000,'commercial-v1','draft',1,'{}']);
  const app=express();
  app.use(express.json());
  await installOpenWeightRuns(app,{
    db,storage:{get:id=>objects.get(id),put:(id,value)=>objects.set(id,value),remove:id=>objects.delete(id)},
    approvedHost:true,protectedRuntime:true,
    env:{CONFIDENTIAL_RUNTIME:'phala',CONFIDENTIAL_READY:'true',PHALA_STARTUP_RECEIPT:'startup',
      PHALA_AI_API_KEY:'synthetic',PHALA_MODEL:TRIAL_MODELS[0],BLIND_TRIALS_MODELS_READY:'true'},
    authenticated(req,_res,next){req.wallet=req.get('x-wallet');next();},
    async infer({model,messages}){
      assert.equal(model,TRIAL_MODELS[1]);
      assert.match(messages[0].content,/Compare the sources/);
      assert.deepEqual(JSON.parse(messages[1].content).sources,[{dataset,excerpt:content}]);
      return {answer:'Wholesale demand rose.',evidence:verified?{provider:'phala',receiptId:'verified-run'}:null};
    }
  });
  app.use((_err,_req,res,_next)=>res.sendStatus(500));
  const server=app.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(async()=>{
    await new Promise(resolve=>server.close(resolve));
    await db.close();
    await rm(dir,{recursive:true,force:true});
  });
  const call=(wallet,path,body)=>fetch('http://127.0.0.1:'+server.address().port+'/api/open-weight-runs'+path,{
    headers:{'x-wallet':wallet,'content-type':'application/json'},
    ...(body===undefined?{}:{method:'POST',body:JSON.stringify(body)})
  });
  const spec={model:TRIAL_MODELS[1],policy:'comparison',datasets:[dataset],consent:true};
  assert.equal((await call('buyer','',spec)).status,409);
  await db.query('INSERT INTO licenses VALUES(?,?,?,?,?,?)',[randomUUID(),'buyer',dataset,randomUUID(),'terms',1]);
  const job=await (await call('buyer','',spec)).json();
  const path='/'+job.id;
  const question={question:'What changed?',consent:true};
  assert.equal((await call('buyer',path+'/run',question)).status,409);
  assert.equal((await call('buyer',path+'/approve/'+dataset,{approve:true})).status,409);
  assert.equal((await call('owner',path+'/approve/'+dataset,{approve:true})).status,200);
  assert.equal((await call('buyer',path+'/run',question)).status,500);
  verified=true;
  const run=await call('buyer',path+'/run',question);
  assert.equal(run.status,201);
  const receipt=await run.json();
  assert.equal(receipt.evidence.receiptId,'verified-run');
  assert.deepEqual(receipt.sources,[{dataset,commitment}]);
  assert.equal((await call('owner','/receipts/'+receipt.id)).status,404);
  assert.deepEqual(await (await call('buyer','/receipts/'+receipt.id)).json(),receipt);
  await db.query('DELETE FROM licenses WHERE dataset=?',[dataset]);
  assert.equal((await call('buyer',path+'/run',question)).status,409);
});
