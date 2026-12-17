import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import express from 'express';
import bs58 from 'bs58';
import {openDb} from '../backend/db.mjs';
import {installLicenseExchange} from '../backend/license-exchange.mjs';

test('contributor-approved exchanges move one grant only after verified settlement',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'loom-exchange-'));
  const db=await openDb({DATA_DIR:dir});
  const [contributor,seller,buyer]=[1,2,3].map(n=>bs58.encode(Buffer.alloc(32,n)));
  const [dataset,license,order]=Array.from({length:3},randomUUID);
  await db.query('CREATE TABLE exclusive_offers(order_id TEXT)');
  await db.query('CREATE TABLE sealed_auctions(dataset TEXT)');
  await db.query('INSERT INTO datasets VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    [dataset,contributor,'Test data','Other','','','','commitment','fingerprint',1000000,'research-v1','published',1,'{}']);
  await db.query('INSERT INTO orders VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    [order,seller,dataset,contributor,'platform',1000000,700000,300000,'original','wire','old-signature',1,2,'paid']);
  await db.query('INSERT INTO licenses VALUES (?,?,?,?,?,?)',[license,seller,dataset,order,'Original terms',1]);
  const app=express();
  app.use(express.json());
  await installLicenseExchange(app,{db,payments:true,env:{PLATFORM_WALLET:'platform'},
    authenticated:(req,res,next)=>{req.wallet=req.get('x-wallet');return req.wallet?next():res.sendStatus(401);},
    build:async ({royalties,license:terms})=>{
      assert.deepEqual(royalties,[{recipient:contributor,amount:'175000'}]);
      assert.ok(terms.startsWith('Original terms'));
      return {simulation:true,message:'transfer'};
    },
    verify:async (signature,message)=>{assert.equal(signature,'1'.repeat(88));assert.equal(message,'transfer');},
  });
  const server=app.listen(0,'127.0.0.1');
  await new Promise(resolve=>server.once('listening',resolve));
  t.after(async()=>{await new Promise(resolve=>server.close(resolve));await db.close();await rm(dir,{recursive:true,force:true});});
  async function post(path,wallet,body){
    return fetch('http://127.0.0.1:'+server.address().port+'/api/license-exchange'+path,{
      method:'POST',headers:{'x-wallet':wallet,'Content-Type':'application/json'},body:JSON.stringify(body),
    });
  }
  const proposal={license,buyer,price:1000000,contributorShare:25};
  const created=await post('',seller,proposal);
  assert.equal(created.status,201);
  assert.equal((await post('',seller,proposal)).status,409);
  const path='/'+(await created.json()).id;
  const checkout={version:0,accept:true};
  assert.equal((await post(path+'/checkout',buyer,checkout)).status,409);
  assert.equal((await post(path+'/approve',seller,{consent:true})).status,409);
  assert.equal((await post(path+'/approve',contributor,{consent:true})).status,200);
  assert.equal((await post(path+'/checkout',buyer,checkout)).status,200);
  assert.equal((await post(path+'/cancel',seller,{})).status,409);
  assert.equal((await db.one('SELECT buyer FROM licenses WHERE id=?',[license])).buyer,seller);
  assert.equal((await post(path+'/confirm',buyer,{signature:'2'.repeat(88)})).status,409);
  const confirmations=await Promise.all([1,2].map(()=>post(path+'/confirm',buyer,{signature:'1'.repeat(88)})));
  assert.deepEqual(confirmations.map(response=>response.status),[200,200]);
  const moved=await db.one('SELECT buyer,order_id,terms FROM licenses WHERE id=?',[license]);
  assert.equal(moved.buyer,buyer);
  assert.equal(moved.order_id,order);
  assert.ok(moved.terms.startsWith('Original terms'));
});
