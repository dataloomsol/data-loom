import assert from 'node:assert/strict';
import test from 'node:test';
import {createSecondOpinion} from '../backend/second-opinion.mjs';

test('verified decline permits one retry of the same prompt in the same session',async()=>{
  const run=createSecondOpinion({primary:'approved/primary',alternate:'approved/alternate'});
  const executed=[];
  const request={prompt:'Summarize a synthetic example.',session:'session-a',async complete({model,messages}){
    executed.push(model);
    assert.equal(messages.at(-1).content,request.prompt);
    return {answer:model==='approved/primary'?'[DECLINED] Cannot summarize.':'A second opinion.',
      evidence:{provider:'phala',receiptId:'rcpt-'+executed.length}};
  }};
  const first=await run(request);
  assert.match(first.retryToken,/^[a-f0-9]{64}$/);
  const retry={...request,retry:first.retryToken};
  await assert.rejects(run({...retry,session:'session-b'}),/does not match/);
  await assert.rejects(run({...retry,prompt:'Changed.'}),/does not match/);
  const second=await run(retry);
  assert.equal(second.model,'approved/alternate');
  assert.notEqual(second.evidence.receiptId,first.evidence.receiptId);
  await assert.rejects(run(retry),/does not match/);
  assert.deepEqual(executed,['approved/primary','approved/alternate']);
});

test('ordinary answers do not grant a retry and authorizations expire',async()=>{
  let now=0;
  const run=createSecondOpinion({primary:'first',alternate:'second',now:()=>now});
  const request={prompt:'A test',session:'session',complete:async()=>({
    answer:'An ordinary answer.',evidence:{provider:'phala',receiptId:'rcpt-1'}})};
  assert.equal((await run(request)).retryToken,undefined);
  const first=await run({...request,complete:async()=>({
    answer:'[DECLINED] Test decline.',evidence:{provider:'phala',receiptId:'rcpt-2'}})});
  now=5*60_000;
  await assert.rejects(run({...request,retry:first.retryToken}),/expired/);
  await assert.rejects(run({...request,complete:async()=>({answer:'[DECLINED]'})}),/receipt required/);
});
