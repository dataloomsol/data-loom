import assert from 'node:assert/strict';
import test from 'node:test';
import {reconcile} from '../backend/confidential-reconciliation.mjs';

const line=(id,amountMinor,currency='USD')=>({id,amountMinor,currency,privateMemo:'not for release'});
const left=JSON.stringify([line('shared',500),line('unrelated',2000),line('same',50)]);
const right=JSON.stringify([line('same',50),line('shared',600,'EUR'),line('other',1)]);
test('releases only agreed discrepancy metadata about matched IDs',()=>{
  assert.deepEqual(reconcile(left,right,'count'),{discrepancyCount:1});
  assert.deepEqual(reconcile(left,right,'matched-ids'),{discrepancyCount:1,
    discrepancies:[{id:'shared',fields:['amountMinor','currency']}]});
});
test('rejects duplicate IDs and non-integer amounts',()=>{
  assert.throws(()=>reconcile(left,JSON.stringify([line('shared',1),line('shared',2)]),'count'),/Duplicate/);
  assert.throws(()=>reconcile(left,JSON.stringify([line('shared',1.5)]),'count'));
});
