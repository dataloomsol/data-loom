import {z} from 'zod';
import {inferenceProtocol} from '../sealed-upload-crypto.mjs';
import {verifiedCompletion} from './phala-inference.mjs';
import {installSealedEndpoint} from './sealed-uploads.mjs';

const base = '/api/quantum-inference';
const input = z.strictObject({prompt: z.string().trim().min(1).max(2000), consent: z.literal(true)});

export function installQuantumInference(app, {
  env, protectedRuntime, approvedHost, attestationClient, authenticated,
  complete = verifiedCompletion, collateralForQuote
}) {
  const wallets = new Set((env.QUANTUM_INFERENCE_WALLETS || '').split(',').map(value => value.trim()).filter(Boolean));
  const enabled = env.ENABLE_QUANTUM_INFERENCE === 'true' && protectedRuntime && approvedHost &&
    Boolean(attestationClient && env.CONFIDENTIAL_READY === 'true' && env.PHALA_STARTUP_RECEIPT && wallets.size);
  let running = false;
  const authorized = (req, res, next) => authenticated(req, res, () => {
    if (!wallets.has(req.wallet)) return res.status(403).json({error: 'This wallet has no access to sealed inference.'});
    next();
  });

  app.get(base + '/status', authenticated, (req, res) => {
    res.set('Cache-Control', 'no-store').json({enabled: enabled && wallets.has(req.wallet), protocol: inferenceProtocol});
  });
  installSealedEndpoint(app, {
    base, enabled, authenticated: authorized, attestationClient, collateralForQuote,
    purpose: inferenceProtocol, plaintextLimit: 8192, encryptedResponse: true,
    async accept(req, res, body, _descriptor, sealResponse) {
      const {prompt} = input.parse(body);
      if (running) return res.status(429).json({error: 'A sealed inference request is already running.'});
      running = true;
      try {
        const {answer, evidence} = await complete({env, messages: [{role: 'user', content: prompt}]});
        return res.set('Cache-Control', 'no-store').json(await sealResponse({answer, evidence}));
      } catch {
        return res.status(503).json({error: 'A verified encrypted answer was unavailable.'});
      } finally {
        running = false;
      }
    }
  });
}
