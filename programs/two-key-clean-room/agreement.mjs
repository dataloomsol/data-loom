import {createHash, randomBytes} from 'node:crypto';
import {AccountRole, getAddressEncoder} from '@solana/kit';

export const roomSize = 176;

const encoder = getAddressEncoder();
const bytes = address => Buffer.from(encoder.encode(address));
const digest = value => createHash('sha256').update(value).digest('hex');
function hex32(value){
  if(typeof value!=='string'||!(/^[a-f0-9]{64}$/).test(value))throw Error('Expected a 32-byte lowercase hex value');
  return Buffer.from(value,'hex');
}

export const makeOpening = () => randomBytes(32).toString('hex');

function commit(domain,room,digestHex,opening){
  const salt=hex32(opening);
  if(salt.every(byte=>byte===0))throw Error('Use a private random commitment opening');
  return digest(Buffer.concat([Buffer.from(domain+'\0'),bytes(room),hex32(digestHex),salt]));
}

export function agreementCommitment({room,agreement,opening}){
  return commit('dataloom-two-key-agreement-v1',room,digest(JSON.stringify(agreement)),opening);
}

export function resultCommitment({room,agreement,report,opening}){
  const expected=digest(JSON.stringify(agreement));
  if(report.format!=='dataloom-clean-room-v1'||report.room!==agreement.room||report.agreementDigest!==expected){
    throw Error('Result does not belong to this agreement');
  }
  return commit('dataloom-two-key-result-v1',room,digest(JSON.stringify(report)),opening);
}

export function buildRoomInstruction({programAddress,room,authority,operation,partner,verifier,agreement,result,expires}){
  let payload;
  switch(operation){
    case 'propose': {
      if(typeof expires!=='bigint'||expires<=0n||expires>=(1n<<64n))throw Error('Invalid expiry slot');
      const deadline=Buffer.alloc(16);
      deadline.writeBigUInt64LE(expires);
      payload=Buffer.concat([Buffer.from([1]),bytes(partner),bytes(verifier),hex32(agreement),deadline]);
      break;
    }
    case 'approve':
      payload=Buffer.concat([Buffer.from([2]),hex32(agreement)]);
      break;
    case 'record':
      payload=Buffer.concat([Buffer.from([3]),hex32(agreement),hex32(result)]);
      break;
    case 'cancel':
      payload=Buffer.from([4]);
      break;
    default:
      throw Error('Unknown clean room operation');
  }
  const initialize=operation==='propose';
  if(initialize&&typeof room==='string')throw Error('Proposal requires the new room account signer');
  return {
    programAddress,
    accounts:[
      initialize ? {address:room.address,role:AccountRole.WRITABLE_SIGNER,signer:room} :
        {address:typeof room==='string'?room:room.address,role:AccountRole.WRITABLE},
      {address:authority.address,role:AccountRole.READONLY_SIGNER,signer:authority}
    ],
    data:payload
  };
}

export function readRoom(account,programAddress){
  if(!account||account.programAddress!==programAddress||account.data.length!==roomSize||account.executable){
    throw Error('Invalid clean room account');
  }
  const data=Buffer.from(account.data);
  const state=['empty','proposed','approved','complete','cancelled'][data[0]];
  if(!state)throw Error('Unknown clean room state');
  return {state,agreement:data.subarray(104,136).toString('hex'),
    result:state==='complete'?data.subarray(136,168).toString('hex'):null,expires:data.readBigUInt64LE(168)};
}
