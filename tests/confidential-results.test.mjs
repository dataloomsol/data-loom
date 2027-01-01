import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import bs58 from 'bs58';
import express from 'express';
import {openDb} from '../backend/db.mjs';
import {installConfidentialResults} from '../backend/confidential-results.mjs';
import {hash} from '../backend/security.mjs';

test('scheduled report releases only shared fields to the buyer and honors revocation',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'loom-results-'));
  const db=await openDb({DATA_DIR:directory});
  const app=express();
  app.use(express.json());
  const accounts=[1,2,3,4].map(n=>bs58.encode(Buffer.alloc(32,n)));
  const [buyer,first,second,outsider]=accounts;
  const versions=new Map();
  let quotes=0;
  const tick=await installConfidentialResults(app,{
    db,storage:{get:async version=>versions.get(version)},
    authenticated:(req,_res,next)=>{req.wallet=req.get('X-Test-Wallet');next();},
    env:{ENABLE_CONFIDENTIAL_RESULTS:'true'},
    protectedRuntime:true,approvedHost:true,
    attestationClient:{getQuote:async digest=>{quotes++;return {quote:digest.toString('hex')};}}
  });
  const server=app.listen(0,'127.0.0.1');
  t.after(async()=>{
    app.emit('loom-close');
    await new Promise(resolve=>server.close(resolve));
    await db.close();
    await rm(directory,{recursive:true,force:true});
  });
  if(!server.listening)await new Promise(resolve=>server.once('listening',resolve));
  const prefix='http://127.0.0.1:'+server.address().port+'/api/confidential-results';
  const request=(route,wallet,method='GET',body)=>fetch(prefix+route,{
    method,headers:{'X-Test-Wallet':wallet,'Content-Type':'application/json'},
    body:body===undefined?undefined:JSON.stringify(body)
  });
  const data=JSON.stringify(Array.from({length:20},(_,i)=>({sku:'hidden-'+i,onHand:i<3?0:10,weeklyDemand:5})));
  for(const owner of [first,second]){
    const version=randomUUID(),salt=randomUUID();
    versions.set(version,{owner,content:data,salt});
    await db.query('INSERT INTO datasets (id,owner,title,category,description,preview,object_key,commitment,fingerprint,price,license,state,created,analysis) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      [version,owner,'Inventory','', '', '',version,hash(salt+'\n'+data),'',0,'private','draft',Date.now(),'{}']);
  }
  const [left,right]=versions.keys();
  const created=await request('',buyer,'POST',{
    title:'Weekly inventory',suppliers:[first,second],cadence:'weekly',expires:Date.now()+8*86400000,consent:true
  });
  assert.equal(created.status,201);
  const {id}=await created.json();
  const route='/'+id;
  const approve=(wallet,version,fields)=>request(route+'/grant',wallet,'PUT',{version,fields,consent:true});
  assert.equal((await approve(outsider,left,['stockoutRisk'])).status,409);
  assert.equal((await approve(first,right,['stockoutRisk'])).status,409);
  assert.equal((await approve(first,left,['stockoutRisk','inventoryHealth'])).status,204);
  await tick();
  assert.equal(quotes,0);
  assert.equal((await request(route+'/latest',buyer)).status,404);
  assert.equal((await approve(second,right,['stockoutRisk'])).status,204);
  await db.query('UPDATE confidential_results SET lease_until=0 WHERE id=?',[id]);
  await Promise.all([tick(),tick()]);
  const latest=await request(route+'/latest',buyer);
  assert.equal(latest.status,200);
  assert.equal(latest.headers.get('cache-control'),'no-store');
  const {report,attestation}=await latest.json();
  assert.deepEqual(report.result,{stockoutRisk:'moderate'});
  assert.equal(report.snapshots.length,2);
  assert.equal(attestation.reportData,hash(JSON.stringify(report)));
  assert.equal(attestation.quote,attestation.reportData);
  assert.equal(quotes,1);
  assert.equal((await request(route+'/latest',first)).status,404);
  assert.equal((await request(route+'/grant',second,'DELETE')).status,204);
  assert.equal((await request(route+'/latest',buyer)).status,404);
});
