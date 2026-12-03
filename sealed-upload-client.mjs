import {verify} from '@phala/dcap-qvl';
import {binding, hex, kem, lifetime, maximumPlaintext, payloadKey, protocol, quoteBinding, unhex} from './sealed-upload-crypto.mjs';

export {circuitProtocol, circuitResultProtocol} from './sealed-upload-crypto.mjs';

const measurements = ['mrTd', 'mrConfigId', 'rtMr0', 'rtMr1', 'rtMr2', 'rtMr3'];
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const base = '/api/sealed-uploads';

export function parseUploadPins(text) {
  let pins;
  try {
    pins = JSON.parse(text);
    if (!pins || Object.keys(pins).length !== measurements.length) throw Error('Unexpected fields');
    for (const name of measurements) unhex(pins[name], 48);
  } catch {
    throw Error('Use an independently verified Data Loom measurement file with all six TDX measurements.');
  }
  return pins;
}

function base64(bytes) {
  let text = '';
  for (let i = 0; i < bytes.length; i += 8192) {
    text += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return btoa(text);
}

export function sealDataset(api, wallet, pins, dataset, verifyQuote = verify) {
  return submitSealed(api, wallet, pins, dataset, {base, purpose: protocol, verifyQuote});
}

export async function submitSealed(api, wallet, pins, payload, {
  base, purpose, verifyQuote = verify, plaintextLimit = maximumPlaintext, verifyResult, encryptedResponse = false
}) {
  const nonce = hex(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = await api(base + '/challenge', {nonce});
  const {descriptor} = challenge;
  if (challenge.protocol !== purpose || !uuid.test(descriptor?.id) ||
      descriptor.nonce !== nonce || descriptor.wallet !== wallet ||
      !Number.isSafeInteger(descriptor.expires) || descriptor.expires <= Date.now() ||
      descriptor.expires > Date.now() + lifetime + 5000) throw Error('Invalid sealed upload challenge.');

  const publicKey = unhex(descriptor.publicKey, kem.lengths.publicKey);
  const additionalData = binding(descriptor, purpose);
  try {
    await verifyBoundQuote(challenge.quote, challenge.collateral, pins, additionalData, purpose, verifyQuote);
  } catch {
    throw Error('The protected upload key could not be verified. No submission was sent.');
  }

  const plaintext = new TextEncoder().encode(JSON.stringify(payload));
  let sharedSecret;
  try {
    if (plaintext.length > plaintextLimit) throw Error('Reviewed draft is too large for a sealed upload.');
    const encapsulated = kem.encapsulate(publicKey);
    sharedSecret = encapsulated.sharedSecret;
    const key = await payloadKey(sharedSecret, additionalData, 'encrypt', purpose);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = new Uint8Array(await crypto.subtle.encrypt({
      name: 'AES-GCM', iv, additionalData
    }, key, plaintext));
    if (descriptor.expires <= Date.now()) throw Error('Sealed upload challenge expired. Try again.');
    let result = await api(base, {id: descriptor.id, encapsulation: hex(encapsulated.cipherText), iv: hex(iv), ciphertext: base64(ciphertext)});
    if (encryptedResponse) {
      if (result?.id !== descriptor.id || typeof result.ciphertext !== 'string' || result.ciphertext.length > 65536) {
        throw Error('Invalid encrypted answer.');
      }
      const responseKey = await payloadKey(sharedSecret, additionalData, 'decrypt', purpose, 'response');
      const answer = new Uint8Array(await crypto.subtle.decrypt({
        name: 'AES-GCM', iv: unhex(result.iv, 12), additionalData
      }, responseKey, Uint8Array.from(atob(result.ciphertext), ch => ch.charCodeAt(0))));
      try {
        result = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(answer));
      } finally {
        answer.fill(0);
      }
    }
    if (verifyResult) await verifyResult(result, challenge.collateral, descriptor);
    return result;
  } finally {
    plaintext.fill(0);
    sharedSecret?.fill(0);
  }
}


export async function verifyBoundQuote(quote, collateral, pins, data, purpose, verifyQuote = verify) {
  if (typeof quote !== 'string' || quote.length > 65536) throw Error('Invalid quote');
  const raw = unhex(quote, quote.length / 2);
  const checked = verifyQuote(raw, collateral, Math.floor(Date.now() / 1000));
  const report = checked.report.asTd10() ?? checked.report.asTd15();
  const expected = hex(await quoteBinding(data, purpose));
  if (!report || checked.status !== 'UpToDate' || checked.advisory_ids.length !== 0 ||
      hex(report.reportData) !== expected ||
      !measurements.every(name => hex(report[name]) === pins[name])) throw Error('Attestation mismatch');
}
