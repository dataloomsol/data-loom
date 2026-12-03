import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {binding, hex, kem, lifetime, maximumPlaintext, payloadKey, protocol, quoteBinding, unhex} from '../sealed-upload-crypto.mjs';

const challenge = z.strictObject({nonce: z.string().regex(/^[a-f0-9]{64}$/)});
const maxCiphertext = 4 * Math.ceil((maximumPlaintext + 16) / 3);
const envelope = z.strictObject({
  id: z.string().uuid(),
  encapsulation: z.string().length(kem.lengths.cipherText * 2).regex(/^[a-f0-9]+$/),
  iv: z.string().regex(/^[a-f0-9]{24}$/),
  ciphertext: z.string().min(24).max(maxCiphertext).regex(/^[A-Za-z0-9+/]+={0,2}$/)
});

async function fetchCollateral(quote) {
  const {getCollateral} = await import('@phala/dcap-qvl');
  return getCollateral('https://pccs.phala.network/sgx/certification/v4/', quote);
}

export function installSealedUploads(app, {saveDataset, ...options}) {
  const base = '/api/sealed-uploads';
  app.get(base + '/status', (_req, res) => res.json({enabled: options.enabled, protocol}));
  installSealedEndpoint(app, {base, accept: saveDataset, ...options});
}

export function installSealedEndpoint(app, {
  base, enabled, authenticated, attestationClient, accept, purpose = protocol,
  plaintextLimit = maximumPlaintext, ready, encryptedResponse = false, collateralForQuote = fetchCollateral
}) {
  if (!enabled) return;

  const challenges = new Map();

  function discard(entry) {
    challenges.delete(entry.descriptor.id);
    clearTimeout(entry.timer);
    entry.secretKey.fill(0);
  }

  app.post(base + '/challenge', authenticated, async (req, res) => {
    const {nonce} = challenge.parse(req.body);
    if (ready && !await ready()) return res.status(503).json({error: 'Protected service is not ready.'});
    if (challenges.size >= 128) return res.status(429).json({error: 'Sealed upload capacity reached. Try again shortly.'});
    const {publicKey, secretKey} = kem.keygen();
    const descriptor = {
      id: randomUUID(), nonce, wallet: req.wallet, publicKey: hex(publicKey), expires: Date.now() + lifetime
    };
    const entry = {descriptor, secretKey, sessionHash: req.sessionHash, ready: false};
    entry.timer = setTimeout(() => discard(entry), lifetime);
    entry.timer.unref();
    challenges.set(descriptor.id, entry);
    try {
      const reportData = await quoteBinding(binding(descriptor, purpose), purpose);
      const quote = (await attestationClient.getQuote(Buffer.from(reportData)))?.quote;
      if (typeof quote !== 'string' || !/^(?:[a-f0-9]{2}){1,32768}$/i.test(quote)) throw Error('Invalid quote');
      const collateral = await collateralForQuote(Buffer.from(quote, 'hex'));
      if (Date.now() >= descriptor.expires) throw Error('Expired upload challenge');
      entry.ready = true;
      res.json({protocol: purpose, descriptor, quote: quote.toLowerCase(), collateral});
    } catch {
      discard(entry);
      res.status(503).json({error: 'Sealed upload attestation unavailable. Try again.'});
    }
  });

  app.post(base, authenticated, async (req, res) => {
    const sealed = envelope.parse(req.body);
    const entry = challenges.get(sealed.id);
    if (!entry?.ready || entry.descriptor.wallet !== req.wallet || entry.sessionHash !== req.sessionHash ||
        Date.now() >= entry.descriptor.expires) {
      return res.status(409).json({error: 'Sealed upload challenge expired or unavailable. Start a new upload.'});
    }

    // Consume before decryption so parallel requests cannot reuse the challenge.
    challenges.delete(sealed.id);
    clearTimeout(entry.timer);
    let secret;
    let plaintext;
    let body;
    let sealResponse;
    try {
      const ciphertext = Buffer.from(sealed.ciphertext, 'base64');
      if (ciphertext.length > plaintextLimit + 16 || ciphertext.toString('base64') !== sealed.ciphertext) {
        throw Error('Invalid ciphertext');
      }
      const additionalData = binding(entry.descriptor, purpose);
      secret = kem.decapsulate(unhex(sealed.encapsulation, kem.lengths.cipherText), entry.secretKey);
      const key = await payloadKey(secret, additionalData, 'decrypt', purpose);
      plaintext = new Uint8Array(await crypto.subtle.decrypt({
        name: 'AES-GCM', iv: unhex(sealed.iv, 12), additionalData
      }, key, ciphertext));
      body = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(plaintext));
      if (encryptedResponse) {
        const responseKey = await payloadKey(secret, additionalData, 'encrypt', purpose, 'response');
        sealResponse = async value => {
          const bytes = new TextEncoder().encode(JSON.stringify(value));
          try {
            const iv = crypto.getRandomValues(new Uint8Array(12));
            const ciphertext = await crypto.subtle.encrypt({name: 'AES-GCM', iv, additionalData}, responseKey, bytes);
            return {id: sealed.id, iv: hex(iv), ciphertext: Buffer.from(ciphertext).toString('base64')};
          } finally {
            bytes.fill(0);
          }
        };
      }
    } catch {
      return res.status(400).json({error: 'Sealed upload could not be opened. Start a new upload.'});
    } finally {
      entry.secretKey.fill(0);
      secret?.fill(0);
      plaintext?.fill(0);
    }
    return accept(req, res, body, entry.descriptor, sealResponse);
  });
}
