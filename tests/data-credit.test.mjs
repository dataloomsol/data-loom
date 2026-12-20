import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {openDb} from '../backend/db.mjs';
import {installDataCredit} from '../backend/data-credit.mjs';

test('checkout credits require a paid evaluation of the exact version and reserve it once',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'loom-credit-'));
  const db=await openDb({DATA_DIR:dir});
  t.after(async()=>{await db.close?.();await rm(dir,{recursive:true,force:true});});
  await db.query('CREATE TABLE trial_orders(id TEXT PRIMARY KEY,buyer TEXT,dataset TEXT,owner TEXT,price BIGINT,commitment TEXT,state TEXT,signature TEXT)');
  const credit=await installDataCredit({post(){}},{db});
  const dataset={id:'dataset',owner:'seller',commitment:'version-one',price:25_000_000};
  await db.query('INSERT INTO data_credit_offers VALUES (?,?,?,?,?)',
    [dataset.id,dataset.commitment,dataset.owner,30_000_000,Date.now()+60_000]);
  await db.query('INSERT INTO trial_orders VALUES (?,?,?,?,?,?,?,?)',
    ['evaluation','buyer',dataset.id,dataset.owner,20_000_000,dataset.commitment,'prepared',null]);

  assert.equal(await credit.eligible(db,dataset,'buyer'),null);
  await db.query("UPDATE trial_orders SET state='paid',signature='verified'");
  assert.equal(await credit.eligible(db,dataset,'other-buyer'),null);
  assert.equal(await credit.eligible(db,{...dataset,commitment:'version-two'},'buyer'),null);
  assert.deepEqual(await credit.eligible(db,{...dataset,price:1_000_000},'buyer'),{trial:'evaluation',amount:990_000});

  const eligible=await credit.eligible(db,dataset,'buyer');
  assert.deepEqual(eligible,{trial:'evaluation',amount:20_000_000});
  assert.equal(await db.transaction(tx=>credit.reserve(tx,dataset,'buyer','first-order',eligible)),true);
  assert.equal(await db.transaction(tx=>credit.reserve(tx,dataset,'buyer','second-order',eligible)),false);
  await db.query("DELETE FROM data_credit_redemptions WHERE trial='evaluation'");
  await db.query('UPDATE data_credit_offers SET expires=0');
  assert.equal(await credit.eligible(db,dataset,'buyer'),null);
});
