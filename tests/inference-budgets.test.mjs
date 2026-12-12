import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {openDb} from '../backend/db.mjs';
import {installInferenceBudgets} from '../backend/inference-budgets.mjs';

test('wallet cap serializes reservations across grants and allows retry after release',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'loom-budget-'));
 const db=await openDb({DATA_DIR:dir});
 const routes=new Map();
 const app={get(){},post(path,_auth,handler){routes.set(path,handler)}};
 try{
  await db.query(`CREATE TABLE agent_grants(id TEXT PRIMARY KEY,buyer TEXT,token_hash TEXT,
   cap BIGINT,spent BIGINT,revoked INTEGER,pending TEXT)`);
  const grants=[];
  for(let i=0;i<10;i++){
   const grant={id:'grant-'+i,buyer:'buyer',token_hash:'token-'+i};
   await db.query('INSERT INTO agent_grants VALUES(?,?,?,100,0,0,NULL)',[grant.id,grant.buyer,grant.token_hash]);
   grants.push(grant);
  }
  const reserve=await installInferenceBudgets(app,{db,authenticated(){},bearer(){}});
  async function cap(value){
   let status=200;
   await routes.get('/api/my/inference-budget')({wallet:'buyer',body:{capMicros:value}},
    {status(code){status=code;return this},json(){}});
   return status;
  }
  assert.equal(await cap(100),200);
  const results=await Promise.all(grants.map((g,i)=>reserve(g,'job-'+i,30)));
  assert.equal(results.filter(Boolean).length,3);
  assert.equal(await cap(89),409);
  const accepted=results.indexOf(true);
  const rejected=results.indexOf(false);
  await db.query('UPDATE agent_grants SET pending=NULL,spent=spent-30 WHERE id=? AND pending=?',
   [grants[accepted].id,'job-'+accepted]);
  assert.equal(await reserve(grants[rejected],'retry',30),true);
  assert.equal((await db.one('SELECT SUM(spent) AS spent FROM agent_grants')).spent,90);
 }finally{
  await db.close();
  await rm(dir,{recursive:true,force:true});
 }
});
