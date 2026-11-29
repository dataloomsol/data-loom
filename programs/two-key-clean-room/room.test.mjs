import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {
  appendTransactionMessageInstructions,createTransactionMessage,generateKeyPairSigner,
  lamports,pipe,setTransactionMessageConfig,setTransactionMessageFeePayerSigner,signTransactionMessageWithSigners
} from '@solana/kit';
import {getCreateAccountInstruction} from '@solana-program/system';
import {FailedTransactionMetadata,LiteSVM} from 'litesvm';
import {checkOpening} from '../../two-key-clean-room.js';
import {analyzeCleanRoom} from '../../backend/clean-room.mjs';
import {agreementCommitment,buildRoomInstruction,makeOpening,readRoom,resultCommitment,roomSize} from './agreement.mjs';

test('real LiteSVM bytecode anchors a Data Loom result once after both approvals',async()=>{
  const svm=new LiteSVM();
  const [program,payer,first,second,verifier,stranger]=await Promise.all(
    Array.from({length:6},()=>generateKeyPairSigner()));
  const programAddress=program.address;
  svm.addProgramFromFile(programAddress,fileURLToPath(new URL('./build/two_key_clean_room_candidate.so',import.meta.url)));
  svm.airdrop(payer.address,lamports(3_000_000_000n));

  const plan=async instructions=>{
    svm.expireBlockhash();
    return pipe(createTransactionMessage({version:1}),
      message=>setTransactionMessageConfig({computeUnitLimit:40000,loadedAccountsDataSizeLimit:65536},message),
      message=>setTransactionMessageFeePayerSigner(payer,message),
      message=>svm.setTransactionMessageLifetimeUsingLatestBlockhash(message),
      message=>appendTransactionMessageInstructions(instructions,message),
      signTransactionMessageWithSigners);
  };
  const run=async(instructions,accepted)=>{
    const tx=await plan(instructions);
    const simulation=svm.simulateTransaction(tx);
    assert.equal(!(simulation instanceof FailedTransactionMetadata),accepted,
      simulation instanceof FailedTransactionMetadata?simulation.toString():'Simulation unexpectedly succeeded');
    if(!accepted){
      assert.doesNotMatch(simulation.toString(),/AccessViolation|StackAccessViolation|DivisionByZero|ExceededMaxInstructions/i);
    }
    if(accepted){
      const outcome=svm.sendTransaction(tx);
      assert.ok(!(outcome instanceof FailedTransactionMetadata),outcome.toString());
    }
  };
  const agreement={room:randomUUID(),left:{owner:first.address,dataset:randomUUID(),key:'id'},
    right:{owner:second.address,dataset:randomUUID(),key:'id',outcome:'converted'}};
  const agreementDigest=createHash('sha256').update(JSON.stringify(agreement)).digest('hex');
  const left=Array.from({length:60},(_,i)=>({id:'private-'+i}));
  const right=left.map((row,i)=>({...row,converted:i<26}));
  const result=analyzeCleanRoom(JSON.stringify(left),JSON.stringify(right),
    {leftKey:'id',rightKey:'id',outcome:'converted'});
  assert.deepEqual(result,{status:'released',conversionRatePercent:45});
  const report={format:'dataloom-clean-room-v1',room:agreement.room,agreementDigest,result,created:new Date().toISOString()};
  const opening=makeOpening(),resultOpening=makeOpening();

  async function makeRoom(expires){
    const account=await generateKeyPairSigner();
    const commitment=agreementCommitment({room:account.address,agreement,opening});
    const resultDigest=resultCommitment({room:account.address,agreement,report,opening:resultOpening});
    const ix=(operation,authority,extra={})=>buildRoomInstruction({
      programAddress,room:operation==='propose'?account:account.address,authority,operation,
      partner:second.address,verifier:verifier.address,agreement:commitment,result:resultDigest,expires,...extra});
    const create=getCreateAccountInstruction({payer,newAccount:account,programAddress,
      space:BigInt(roomSize),lamports:lamports(svm.minimumBalanceForRentExemption(BigInt(roomSize)))});
    await run([create,ix('propose',first)],true);
    return {ix,commitment,resultDigest,address:account.address,state:()=>readRoom(svm.getAccount(account.address),programAddress)};
  }
  const deadline=svm.getClock().slot+100n;
  const active=await makeRoom(deadline);
  assert.equal(await checkOpening({kind:'agreement',room:active.address,document:JSON.stringify(agreement),opening}),active.commitment);
  assert.equal(await checkOpening({kind:'result',room:active.address,document:JSON.stringify(report),opening:resultOpening}),active.resultDigest);
  assert.equal(active.state().state,'proposed');
  // Truncated and oversized approval payloads must return a program error without a VM fault.
  const approval=active.ix('approve',second);
  for(const length of [...Array.from({length:33},(_,i)=>i),34]){
    const data=Buffer.concat([approval.data,Buffer.alloc(1)]).subarray(0,length);
    await run([{...approval,data}],false);
  }
  await run([active.ix('record',verifier)],false);
  await run([active.ix('approve',first)],false);
  await run([active.ix('approve',second,{agreement:'ab'.repeat(32)})],false);
  assert.equal(active.state().state,'proposed');
  await run([active.ix('approve',second)],true);
  await run([active.ix('record',stranger)],false);
  await run([active.ix('cancel',stranger)],false);
  await run([active.ix('record',verifier)],true);
  assert.deepEqual(active.state(),{state:'complete',agreement:active.commitment,result:active.resultDigest,expires:deadline});
  await run([active.ix('record',verifier)],false);
  await run([active.ix('cancel',first)],false);

  const cancelled=await makeRoom(deadline);
  assert.notEqual(cancelled.commitment,active.commitment);
  assert.notEqual(cancelled.resultDigest,active.resultDigest);
  await run([cancelled.ix('approve',second,{agreement:active.commitment})],false);
  await run([cancelled.ix('approve',second)],true);
  await run([cancelled.ix('cancel',second)],true);
  await run([cancelled.ix('record',verifier)],false);
  assert.equal(cancelled.state().state,'cancelled');

  const expired=await makeRoom(deadline);
  await run([expired.ix('approve',second)],true);
  svm.warpToSlot(deadline);
  await run([expired.ix('record',verifier)],false);
  assert.equal(expired.state().state,'approved');
  assert.throws(()=>resultCommitment({room:active.address,agreement,opening,report:{...report,room:randomUUID()}}),
    /does not belong/);
});
