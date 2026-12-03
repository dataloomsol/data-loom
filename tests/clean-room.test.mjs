import assert from 'node:assert/strict';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {test} from 'node:test';
import bs58 from 'bs58';
import express from 'express';
import {openDb} from '../backend/db.mjs';
import {analyzeCleanRoom,installCleanRoom} from '../backend/clean-room.mjs';
import {hash} from '../backend/security.mjs';

const fields={leftKey:'exposureId',rightKey:'customerId',outcome:'converted'};
const leftRows=Array.from({length:60},(_,i)=>({exposureId:'private-'+i}));
const rightRows=Array.from({length:60},(_,i)=>({customerId:'private-'+i,converted:i<26}));
const evaluate=(left,right)=>analyzeCleanRoom(JSON.stringify(left),JSON.stringify(right),fields);

test('rounds the matched rate and withholds small cohorts, invalid outcomes, and duplicate identifiers',()=>{
  assert.deepEqual(evaluate(leftRows,rightRows),{status:'released',conversionRatePercent:45});
  assert.deepEqual(evaluate(leftRows.slice(0,49),rightRows),{status:'suppressed'});
  assert.deepEqual(evaluate(leftRows,[...rightRows,rightRows[0]]),{status:'suppressed'});
  assert.deepEqual(evaluate(leftRows,rightRows.map(row=>({...row,converted:false}))),{status:'suppressed'});
  assert.deepEqual(evaluate(leftRows,[...rightRows.slice(1),{customerId:'private-0',converted:'yes'}]),{status:'suppressed'});
});

test('only both consenting owners can run one release for each private version',async t=>{
  const dir=await mkdtemp('/tmp/loom-clean-room-');
  const db=await openDb({DATA_DIR:dir});
  const app=express();
  app.use(express.json());
  const [leftOwner,rightOwner,outsider]=[1,2,3].map(n=>bs58.encode(Buffer.alloc(32,n)));
  const objects=new Map();
  for(const [owner,rows] of [[leftOwner,leftRows],[rightOwner,rightRows]]){
    const id=randomUUID(),salt=randomUUID(),content=JSON.stringify(rows);
    objects.set(id,{salt,content,owner});
    await db.query('INSERT INTO datasets VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      [id,owner,'Dataset','Research','','Preview',id,hash(salt+'\n'+content),id,10000,'research-v1','draft',1,'{}']);
  }
  let storageReads=0,attestationAvailable=true;
  await installCleanRoom(app,{
    db,env:{CONFIDENTIAL_READY:'false'},protectedRuntime:true,approvedHost:true,
    storage:{get:async id=>{storageReads++;return objects.get(id);}},
    attestationClient:{getQuote:async bytes=>attestationAvailable?{quote:bytes.toString('hex')}:null},
    authenticated:(req,res,next)=>{req.wallet=req.get('x-wallet');return req.wallet?next():res.sendStatus(401);}
  });
  const server=app.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(async()=>{
    await new Promise(resolve=>server.close(resolve));
    await db.close();
    await rm(dir,{recursive:true,force:true});
  });
  const base='http://127.0.0.1:'+server.address().port+'/api/clean-room';
  const get=(path,wallet)=>fetch(base+path,{headers:{'x-wallet':wallet}});
  const post=(path,wallet,body={})=>fetch(base+path,{method:'POST',
    headers:{'x-wallet':wallet,'content-type':'application/json'},body:JSON.stringify(body)});
  const [leftDataset,rightDataset]=objects.keys();
  const propose=async()=>{
    const response=await post('',leftOwner,{...fields,leftDataset,rightDataset,partner:rightOwner,consent:true});
    assert.equal(response.status,201);
    const {id,digest}=await response.json();
    return {path:'/'+id,approve:{digest,consent:true}};
  };
  const cancelled=await propose();
  assert.equal((await post(cancelled.path+'/cancel',rightOwner)).status,200);
  assert.equal((await post(cancelled.path+'/approve',rightOwner,cancelled.approve)).status,409);
  const room=await propose(),otherRoom=await propose();
  assert.equal((await get(room.path,outsider)).status,404);
  assert.equal((await post(room.path+'/run',leftOwner)).status,409);
  assert.equal(storageReads,0);
  assert.equal((await post(room.path+'/approve',leftOwner,room.approve)).status,409);
  assert.equal((await post(room.path+'/approve',rightOwner,{...room.approve,digest:'0'.repeat(64)})).status,409);
  for(const entry of [room,otherRoom])assert.equal((await post(entry.path+'/approve',rightOwner,entry.approve)).status,200);
  await db.query('INSERT INTO consent_state VALUES(?,?,?)',[leftDataset,1,Date.now()]);
  assert.equal((await post(room.path+'/run',rightOwner)).status,409);
  assert.equal(storageReads,0);
  await db.query('DELETE FROM consent_state WHERE dataset=?',[leftDataset]);
  attestationAvailable=false;
  assert.equal((await post(room.path+'/run',rightOwner)).status,503);
  attestationAvailable=true;
  const responses=await Promise.all([room,otherRoom].map(entry=>post(entry.path+'/run',rightOwner)));
  assert.deepEqual(responses.map(r=>r.status).sort(),[200,409]);
  const winner=responses.findIndex(r=>r.ok);
  const proof=await responses[winner].json();
  assert.deepEqual(proof.report.result,{status:'released',conversionRatePercent:45});
  assert.equal(proof.attestation.reportData,hash(JSON.stringify(proof.report)));
  assert.equal(JSON.stringify(proof).includes('private-'),false);
  const completed=[room,otherRoom][winner];
  assert.deepEqual(await (await post(completed.path+'/run',leftOwner)).json(),proof);
});
