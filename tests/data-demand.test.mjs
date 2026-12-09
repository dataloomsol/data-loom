import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import express from 'express';
import {openDb} from '../backend/db.mjs';
import {installDataDemand} from '../backend/data-demand.mjs';

test('demand only publishes completed weekly categories with five eligible, distinct opted-in wallets',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'loom-demand-'));
  const db=await openDb({DATA_DIR:dir});
  await db.query(`CREATE TABLE data_missions(id TEXT PRIMARY KEY,buyer TEXT,revoked INTEGER,
    expires BIGINT,report TEXT,order_id TEXT)`);
  let clock=Date.parse('2026-12-10T12:00:00Z');
  const app=express();
  app.use(express.json());
  await installDataDemand(app,{db,enabled:true,now:()=>clock,authenticated(req,res,next){
    req.wallet=req.get('x-wallet');
    return req.wallet?next():res.sendStatus(401);
  }});
  const server=app.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(async()=>{await new Promise(resolve=>server.close(resolve));await db.close();await rm(dir,{recursive:true,force:true});});
  const base='http://127.0.0.1:'+server.address().port+'/api/data-demand';
  const call=(suffix='',wallet,method='GET',body)=>fetch(base+suffix,{method,
    headers:{'content-type':'application/json',...(wallet&&{'x-wallet':wallet})},
    ...(body&&{body:JSON.stringify(body)})});
  async function mission(wallet,shortlist=[]){
    const id=randomUUID();
    const report=JSON.stringify({report:{mission:id,shortlist,goal:{category:'private goal',budget:123456}},
      attestation:{quote:'test-attestation'}});
    await db.query('INSERT INTO data_missions VALUES(?,?,0,?,?,NULL)',[id,wallet,clock+86400000,report]);
    return id;
  }
  const share=(wallet,id,category='industrial')=>call('/signal',wallet,'POST',{mission:id,category,consent:true});
  const first=await mission('buyer-0');
  assert.equal((await share(undefined,first)).status,401);
  assert.equal((await share('other',first)).status,409);
  assert.equal((await share('buyer-0',await mission('buyer-0',[{id:randomUUID()}]))).status,409);
  assert.equal((await share('buyer-0',first)).status,201);
  assert.equal((await share('buyer-0',await mission('buyer-0'),'finance')).status,409);
  for(let i=1;i<=5;i++)assert.equal((await share('buyer-'+i,await mission('buyer-'+i))).status,201);
  assert.equal((await call('/signal','buyer-5','DELETE')).status,200);
  assert.equal((await share('buyer-6',await mission('buyer-6'),'finance')).status,201);
  assert.deepEqual((await (await call()).json()).demand,[]);
  clock=Date.parse('2026-12-14T00:00:00Z');
  const report=await (await call()).json();
  assert.deepEqual(report.demand,[{id:'industrial',label:'Manufacturing and inspection'}]);
  assert.doesNotMatch(JSON.stringify(report),/buyer-|private goal|123456|test-attestation/);
  await call('/signal','buyer-0','DELETE');
  assert.deepEqual((await (await call()).json()).demand,report.demand);
});
