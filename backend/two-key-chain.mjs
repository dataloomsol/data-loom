import {randomBytes} from 'node:crypto';
import {
  AccountRole,address,appendTransactionMessageInstructions,blockhash,compileTransaction,
  createKeyPairSignerFromPrivateKeyBytes,createNoopSigner,createTransactionMessage,getAddressDecoder,
  getAddressEncoder,getTransactionEncoder,lamports,partiallySignTransactionMessageWithSigners,
  setTransactionMessageConfig,setTransactionMessageFeePayer,setTransactionMessageLifetimeUsingBlockhash
} from '@solana/kit';
import {getCreateAccountInstruction} from '@solana-program/system';
import {verifiedCapsuleQuote} from './compute-capsules.mjs';
import {hash} from './security.mjs';
import {GENESIS,rpcClient} from './settlement.mjs';

export const program='AuW3ngRav7hCPKSg3hj44CdHSv3Jc7jwrh36Y3y6QaLr';
const authority='2D62VWkneJduLzDkKcPUXmJtDxSbn4Ts7bxAkwq5oKSx';
const binaryPins=[
  {length:4088,digest:'2201f90bcb09da316dab00a4b505bb9e6441eec1e65c8f0377061fd6492ade49'},
  {length:4112,digest:'f378a6234a7db838092eb45d54cab53e9fe25f0adb00c1a205b2333f3a45c97a'}
];
const programDataLengths=new Set([4133,14373]);
const osImageHash='8db40cb23008d6213668b5816702d100b37b859a8a5bfd18d938ae3a1b3715bd';
const loader='BPFLoaderUpgradeab1e11111111111111111111111';
const size=176;
const encode=getAddressEncoder(),decode=getAddressDecoder();
const key=b=>String(decode.decode(b));
const bytes=value=>Buffer.from(encode.encode(address(value)));
const raw=account=>Buffer.from(account.data[0],'base64');
const secret=()=>randomBytes(32).toString('hex');
const nonceBytes=value=>Buffer.from(value,'hex');
const commit=(kind,room,digest,opening)=>hash(Buffer.concat([
  Buffer.from(`dataloom-two-key-${kind}-v1\0`),bytes(room),nonceBytes(digest),nonceBytes(opening)
]));

export async function createTwoKeyChain({env,attestationClient:client,hostAppId,protectedRuntime,rpcOverride,fetchImpl=fetch}){
  const endpoint=env.CAPSULE_VERIFIER_URL;
  if(!protectedRuntime||env.CONFIDENTIAL_READY!=='true'||!env.PHALA_STARTUP_RECEIPT||
    !env.SOLANA_RPC_URL||!/^http:\/\/127\.0\.0\.1:[0-9]+\/verify$/.test(endpoint||'')||!client?.getKey||!hostAppId)return null;
  const rpc=rpcOverride||rpcClient(env.SOLANA_RPC_URL);
  async function signer(path){
    const data=Buffer.from((await client.getKey(path,'two-key-solana-v1','secp256k1')).key);
    try{
      if(data.length!==32)throw Error('Invalid enclave signer key length');
      return await createKeyPairSignerFromPrivateKeyBytes(data);
    }finally{data.fill(0);}
  }
  const verifier=await signer('data-loom/two-key/verifier');
  const roomSigner=id=>signer('data-loom/two-key/room/'+id);
  const account=async id=>(await rpc('getAccountInfo',[id,{encoding:'base64',commitment:'finalized'}])).value;
  async function verifyProgram(){
    if(await rpc('getGenesisHash')!==GENESIS)throw Error('Wrong Solana network');
    const p=await account(program);
    if(!p?.executable||p.owner!==loader)throw Error('Mainnet Clean Room program unavailable');
    const h=raw(p);
    if(h.length!==36||h.readUInt32LE(0)!==2)throw Error('Unexpected program loader state');
    const data=await account(key(h.subarray(4)));
    if(!data||data.owner!==loader||data.executable)throw Error('Unexpected program data account');
    const b=raw(data);
    if(!programDataLengths.has(b.length)||b.readUInt32LE(0)!==3||b[12]!==1||key(b.subarray(13,45))!==authority||
      !binaryPins.some(({length,digest})=>b.length>=45+length&&hash(b.subarray(45,45+length))===digest&&
        b.subarray(45+length).every(byte=>byte===0)))throw Error('Mainnet bytecode or upgrade authority differs from the release pin');
  }

  async function reserve(room){
    const slot=await rpc('getSlot',[{commitment:'finalized'}]);
    const address=(await roomSigner(room.id)).address;
    const opening=secret();
    return {address,opening,agreement:commit('agreement',address,room.digest,opening),
      verifier:verifier.address,expires:slot+18000,resultOpening:secret()};
  }
  async function state(room,link){
    await verifyProgram();
    const a=await account(link.address);
    if(!a)return {state:'uninitialized'};
    const b=raw(a);
    if(a.owner!==program||a.executable||b.length!==size||!([1,2,3,4].includes(b[0]))||
      key(b.subarray(8,40))!==room.proposer||key(b.subarray(40,72))!==room.partner||
      key(b.subarray(72,104))!==link.verifier||link.verifier!==verifier.address||
      b.subarray(104,136).toString('hex')!==link.agreement||b.readBigUInt64LE(168)!==BigInt(link.expires)){
      throw Error('Finalized room account does not match the approved agreement');
    }
    return {state:['','proposed','approved','complete','cancelled'][b[0]],commitment:b.subarray(136,168).toString('hex')};
  }
  function resultHash(room,link){
    const {report}=JSON.parse(room.document);
    if(report.format!=='dataloom-clean-room-v1'||report.room!==room.id||report.agreementDigest!==room.digest)throw Error('Stored report does not match agreement');
    return commit('result',link.address,hash(JSON.stringify(report)),link.resultOpening);
  }
  async function attest(room,link,result){
    const original=JSON.parse(room.document);
    const reportDigest=hash(JSON.stringify(original.report));
    if(reportDigest!==original.attestation.reportData)throw Error('Result and receipt differ');
    // Bind a fresh quote to the exact report, public anchor, and verifier before cosigning.
    const bound=hash(JSON.stringify(['dataloom-two-key-anchor-v1',program,link.address,link.agreement,
      result,reportDigest,link.verifier,secret()]));
    const quote=await client.getQuote(nonceBytes(bound));
    const response=await fetchImpl(endpoint,{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify(quote),signal:AbortSignal.timeout(30000),redirect:'error'});
    if(!response.ok||!verifiedCapsuleQuote(await response.json(),{
      appId:hostAppId.replace(/^0x/,''),composeHash:env.CONFIDENTIAL_APPROVED_COMPOSE,osImageHash
    },bound))throw Error('Phala receipt verification did not pass');
  }
  async function prepare(room,link,actor,action,version){
    const chain=await state(room,link);
    const payer=address(actor);
    const payerSigner=createNoopSigner(payer);
    const roomAddress=address(link.address);
    const agreement=nonceBytes(link.agreement);
    const instructions=[];
    let signerAccount={address:payer,role:AccountRole.READONLY_SIGNER},roomAccount={address:roomAddress,role:AccountRole.WRITABLE};
    let rent=0,data;
    if(action==='propose'&&chain.state==='uninitialized'&&actor===room.proposer&&room.state==='proposed'){
      const signer=await roomSigner(room.id);
      if(signer.address!==roomAddress)throw Error('Room signer does not match');
      rent=await rpc('getMinimumBalanceForRentExemption',[size]);
      instructions.push(getCreateAccountInstruction({payer:payerSigner,newAccount:signer,space:BigInt(size),
        lamports:lamports(BigInt(rent)),programAddress:address(program)}));
      roomAccount={address:roomAddress,role:AccountRole.WRITABLE_SIGNER,signer};
      const deadline=Buffer.alloc(16);
      deadline.writeBigUInt64LE(BigInt(link.expires));
      data=Buffer.concat([Buffer.from([1]),bytes(room.partner),bytes(link.verifier),agreement,deadline]);
    }else if(action==='approve'&&chain.state==='proposed'&&actor===room.partner&&room.state==='proposed'){
      data=Buffer.concat([Buffer.from([2]),agreement]);
    }else if(action==='record'&&chain.state==='approved'&&room.state==='complete'){
      const result=resultHash(room,link);
      await attest(room,link,result);
      signerAccount={address:verifier.address,role:AccountRole.READONLY_SIGNER,signer:verifier};
      data=Buffer.concat([Buffer.from([3]),agreement,nonceBytes(result)]);
    }else if(action==='cancel'&&['proposed','approved'].includes(chain.state)&&room.state!=='complete'){
      data=Buffer.from([4]);
    }else throw Error('Action does not match the finalized room state');
    instructions.push({programAddress:address(program),accounts:[roomAccount,signerAccount],data});
    const recent=(await rpc('getLatestBlockhash',[{commitment:'confirmed'}])).value;
    let message=setTransactionMessageFeePayer(payer,createTransactionMessage({version}));
    if(version===1)message=setTransactionMessageConfig({computeUnitLimit:40000,loadedAccountsDataSizeLimit:65536},message);
    message=setTransactionMessageLifetimeUsingBlockhash({blockhash:blockhash(recent.blockhash),
      lastValidBlockHeight:BigInt(recent.lastValidBlockHeight)},message);
    message=appendTransactionMessageInstructions(instructions,message);
    const wire=tx=>Buffer.from(getTransactionEncoder().encode(tx)).toString('base64');
    const compiled=compileTransaction(message);
    const simulation=await rpc('simulateTransaction',[wire(compiled),{encoding:'base64',sigVerify:false,commitment:'confirmed'}]);
    if(simulation.value.err)throw Error('Mainnet simulation failed. Check room state and wallet SOL balance.');
    const fee=(await rpc('getFeeForMessage',[Buffer.from(compiled.messageBytes).toString('base64'),{commitment:'confirmed'}])).value;
    if(!Number.isSafeInteger(fee)||!Number.isSafeInteger(rent)||fee<0||rent<0)throw Error('Fee quote unavailable');
    if(action==='record')await verifyProgram();
    return {transaction:wire(await partiallySignTransactionMessageWithSigners(message)),fee,rent,room:link.address,program};
  }
  return {reserve,state,prepare,resultHash,verifier:verifier.address};
}
