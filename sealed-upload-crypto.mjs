import {ml_kem768_x25519} from '@noble/post-quantum/hybrid.js';

export const protocol = 'dataloom-sealed-upload-xwing-v1';
export const inferenceReplayProtocol = 'dataloom-inference-replay-xwing-v1';
export const uncensoredInferenceProtocol = 'dataloom-private-uncensored-inference-xwing-v1';
export const sensitivityRoutingProtocol = 'dataloom-sensitivity-routing-xwing-v1';
export const modelHandoffProtocol = 'dataloom-model-handoff-xwing-v1';
export const secondOpinionProtocol = 'dataloom-private-second-opinion-xwing-v1';
export const inferenceProtocol = 'dataloom-private-inference-xwing-v1';
export const circuitProtocol = 'dataloom-circuit-tracing-xwing-v1';
export const circuitResultProtocol = 'dataloom-circuit-summary-v1';
export const kem = ml_kem768_x25519;
export const lifetime = 300_000;
export const maximumPlaintext = 1024 * 1024;
const encoder = new TextEncoder();

export function binding(descriptor, purpose = protocol) {
  const {id, nonce, wallet, publicKey, expires} = descriptor;
  return encoder.encode(JSON.stringify([purpose, id, nonce, wallet, publicKey, expires]));
}

export async function quoteBinding(additionalData, purpose = protocol) {
  // The public attestation endpoint can quote a caller-supplied 32-byte nonce.
  // A reserved, nonzero second half distinguishes upload keys from those quotes.
  const data = new Uint8Array(64);
  data.set(new Uint8Array(await crypto.subtle.digest('SHA-256', additionalData)));
  data.set(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(purpose + '/attestation'))), 32);
  return data;
}

export async function payloadKey(secret, additionalData, usage, purpose = protocol, direction = 'payload') {
  const material = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey({
    name: 'HKDF',
    hash: 'SHA-256',
    salt: await crypto.subtle.digest('SHA-256', additionalData),
    info: encoder.encode(purpose + '/' + direction)
  }, material, {name: 'AES-GCM', length: 256}, false, [usage]);
}

export const hex = bytes => Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
export function unhex(value, length) {
  if (typeof value !== 'string' || value.length !== length * 2 || !/^[a-f0-9]+$/.test(value)) {
    throw Error('Invalid hex encoding');
  }
  return Uint8Array.from(value.match(/../g), pair => parseInt(pair, 16));
}
