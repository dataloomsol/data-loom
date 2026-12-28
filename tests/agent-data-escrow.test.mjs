import assert from 'node:assert/strict';
import test from 'node:test';
import {compareEscrowFields} from '../backend/agent-data-escrow.mjs';

test('escrow returns only aggregate comparisons of approved numeric fields',()=>{
  const content=JSON.stringify(Array.from({length:12},(_,i)=>({a:i%3,b:1,private:'hidden'})));
  assert.deepEqual(compareEscrowFields(content,{left:'a',right:'b'}),{leftLower:4,rightLower:4,equal:4});
  assert.throws(()=>compareEscrowFields(content,{left:'a',right:'private'}));
  assert.throws(()=>compareEscrowFields('[]',{left:'a',right:'b'}));
});
