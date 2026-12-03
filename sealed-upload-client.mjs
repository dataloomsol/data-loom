import {verify} from '@phala/dcap-qvl';
import {binding, hex, kem, lifetime, maximumPlaintext, payloadKey, protocol, quoteBinding, unhex} from './sealed-upload-crypto.mjs';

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

export async function sealDataset(api, wallet, pins, dataset, verifyQuote = verify) {
  const nonce = hex(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = await api(base + '/challenge', {nonce});
  const {descriptor} = challenge;
  if (challenge.protocol !== protocol || !uuid.test(descriptor?.id) ||
      descriptor.nonce !== nonce || descriptor.wallet !== wallet ||
      !Number.isSafeInteger(descriptor.expires) || descriptor.expires <= Date.now() ||
      descriptor.expires > Date.now() + lifetime + 5000) throw Error('Invalid sealed upload challenge.');

  const publicKey = unhex(descriptor.publicKey, kem.lengths.publicKey);
  const additionalData = binding(descriptor);
  try {
    if (typeof challenge.quote !== 'string' || challenge.quote.length > 65536) throw Error('Invalid quote');
    const raw = unhex(challenge.quote, challenge.quote.length / 2);
    const checked = verifyQuote(raw, challenge.collateral, Math.floor(Date.now() / 1000));
    const report = checked.report.asTd10() ?? checked.report.asTd15();
    const expected = hex(await quoteBinding(additionalData));
    if (!report || checked.status !== 'UpToDate' || checked.advisory_ids.length !== 0 ||
        hex(report.reportData) !== expected ||
        !measurements.every(name => hex(report[name]) === pins[name])) throw Error('Attestation mismatch');
  } catch {
    throw Error('The protected upload key could not be verified. No dataset was sent.');
  }

  const plaintext = new TextEncoder().encode(JSON.stringify(dataset));
  let sharedSecret;
  try {
    if (plaintext.length > maximumPlaintext) throw Error('Reviewed draft is too large for a sealed upload.');
    const encapsulated = kem.encapsulate(publicKey);
    sharedSecret = encapsulated.sharedSecret;
    const key = await payloadKey(sharedSecret, additionalData, 'encrypt');
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = new Uint8Array(await crypto.subtle.encrypt({
      name: 'AES-GCM', iv, additionalData
    }, key, plaintext));
    if (descriptor.expires <= Date.now()) throw Error('Sealed upload challenge expired. Try again.');
    return await api(base, {id: descriptor.id, encapsulation: hex(encapsulated.cipherText), iv: hex(iv), ciphertext: base64(ciphertext)});
  } finally {
    plaintext.fill(0);
    sharedSecret?.fill(0);
  }
}
