import test from 'node:test';import assert from 'node:assert/strict';import {randomBytes} from 'node:crypto';import nacl from 'tweetnacl';import bs58 from 'bs58';import {seal,unseal} from '../backend/storage.mjs';import {splitPayment,verifySignature,redact,analyze} from '../backend/security.mjs';
test('encryption authenticates content and dataset identity',()=>{const key=randomBytes(32),sealed=seal(Buffer.from('private contents'),key,'dataset-a');assert.equal(unseal(sealed,key,'dataset-a').toString(),'private contents');assert.throws(()=>unseal(sealed,key,'dataset-b'));const altered=Buffer.from(sealed);altered[30]^=1;assert.throws(()=>unseal(altered,key,'dataset-a'));assert.throws(()=>unseal(sealed,randomBytes(32),'dataset-a'))});
test('wallet signatures are bound to exact challenge and wallet',()=>{const a=nacl.sign.keyPair(),b=nacl.sign.keyPair(),message='sign in challenge';const sig=bs58.encode(nacl.sign.detached(Buffer.from(message),a.secretKey));assert(verifySignature(bs58.encode(a.publicKey),message,sig));assert(!verifySignature(bs58.encode(b.publicKey),message,sig));assert(!verifySignature(bs58.encode(a.publicKey),message+'x',sig))});
test('royalties preserve every micro-USDC with bounded price',()=>{for(const price of [10000n,10001n,99000001n,1000000000n]){const s=splitPayment(price);assert.equal(s.seller+s.platform,price);assert.equal(s.seller,price*70n/100n)}assert.throws(()=>splitPayment(9999));assert.throws(()=>splitPayment(1000000001))});
test('redaction strips recognisable keys and identifiers',()=>{const result=redact('email a@b.com phone +1 415 555 1234 secret sk-abcdefghijklmnopqrstuv');assert(!result.text.includes('a@b.com'));assert(!result.text.includes('sk-'));assert.equal(result.counts.email,1);assert.equal(result.counts.key,1)});
test('duplicate fingerprint normalizes whitespace and casing',()=>{assert.equal(analyze(' A\nB ').fingerprint,analyze('a b').fingerprint);assert.notEqual(analyze('a b').fingerprint,analyze('a c').fingerprint)});

test('shared redaction masks structured PII and preserves ordinary numeric references',()=>{
  const input=[
    'Full Name: Mei O’Connor',
    'Send to 72 Briar Road, Suite 8',
    'Reach zoë+alerts@example.test or team (at) example (dot) test',
    'Phone: +49 30 123456 ext 987',
    'Backup: (212) 555-0146 x12',
    'Client_Secret="Synthetic_1234567890"',
    'Public release 2025.10.11; order 4910257923; date 2025-10-11'
  ].join('\n');
  const result=redact(input);
  assert.equal(result.text,[
    'Full Name: [NAME REDACTED]',
    'Send to [ADDRESS REDACTED]',
    'Reach [EMAIL REDACTED] or [EMAIL REDACTED]',
    'Phone: [PHONE REDACTED]',
    'Backup: [PHONE REDACTED]',
    '[KEY REDACTED]',
    'Public release 2025.10.11; order 4910257923; date 2025-10-11'
  ].join('\n'));
  assert.deepEqual(result.counts,{email:2,key:1,phone:2,name:1,address:1});
  assert.equal(redact(result.text).text,result.text);
  assert.deepEqual(JSON.parse(redact('{"apiKey":"SyntheticOnly1234567"}').text),{apiKey:'[KEY REDACTED]'});
});
