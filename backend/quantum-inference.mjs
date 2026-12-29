import {z} from 'zod';
import {inferenceProtocol, uncensoredInferenceProtocol, sensitivityRoutingProtocol, modelHandoffProtocol, secondOpinionProtocol} from '../sealed-upload-crypto.mjs';
import {verifiedCompletion} from './phala-inference.mjs';
import {selectSensitivityRoute, sensitivityInput} from './sensitivity-routing.mjs';
import {runModelHandoff} from './model-handoff.mjs';
import {createSecondOpinion} from './second-opinion.mjs';
import {installSealedEndpoint} from './sealed-uploads.mjs';

export function installPrivateUncensoredInference(app, options) {
  const {env} = options;
  const models = [...new Set((env.PRIVATE_UNCENSORED_INFERENCE_MODELS || '').split(',')
    .map(value => value.trim()).filter(value => /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,127}$/.test(value)))];
  installPrivateInference(app, options, {
    base: '/api/private-uncensored-inference', purpose: uncensoredInferenceProtocol, models,
    enabled: env.ENABLE_PRIVATE_UNCENSORED_INFERENCE === 'true' && models.length > 0,
    walletList: env.PRIVATE_UNCENSORED_INFERENCE_WALLETS
  });
}

export function installSensitivityRouting(app, options) {
  const {env} = options;
  const modelId = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,127}$/);
  const policy = z.object({routine: modelId, sensitive: modelId}).safeParse({
    routine: env.SENSITIVITY_ROUTING_ROUTINE_MODEL,
    sensitive: env.SENSITIVITY_ROUTING_SENSITIVE_MODEL
  });
  installPrivateInference(app, options, {
    base: '/api/private-model-routing', purpose: sensitivityRoutingProtocol,
    enabled: env.ENABLE_SENSITIVITY_ROUTING === 'true' && policy.success,
    walletList: env.SENSITIVITY_ROUTING_WALLETS, routingPolicy: policy.data
  });
}

export function installModelHandoff(app, options) {
  const {env} = options;
  const modelId = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,127}$/);
  const policy = z.object({extractor: modelId, reviewer: modelId})
    .refine(({extractor, reviewer}) => extractor !== reviewer)
    .safeParse({extractor: env.MODEL_HANDOFF_EXTRACTOR, reviewer: env.MODEL_HANDOFF_REVIEWER});
  installPrivateInference(app, options, {
    base: '/api/confidential-model-handoff', purpose: modelHandoffProtocol,
    enabled: env.ENABLE_MODEL_HANDOFF === 'true' && policy.success,
    walletList: env.MODEL_HANDOFF_WALLETS, handoffPolicy: policy.data
  });
}

export function installSecondOpinion(app, options) {
  const {env} = options;
  const model = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,127}$/);
  const policy = z.object({primary: model, alternate: model})
    .refine(({primary, alternate}) => primary !== alternate)
    .safeParse({primary: env.SECOND_OPINION_PRIMARY_MODEL, alternate: env.SECOND_OPINION_ALTERNATE_MODEL});
  installPrivateInference(app, options, {
    base: '/api/private-second-opinion', purpose: secondOpinionProtocol,
    enabled: env.ENABLE_SECOND_OPINION === 'true' && policy.success,
    walletList: env.SECOND_OPINION_WALLETS,
    secondOpinion: policy.success ? createSecondOpinion(policy.data) : null
  });
}

export function installQuantumInference(app, options) {
  installPrivateInference(app, options, {
    base: '/api/quantum-inference', purpose: inferenceProtocol,
    enabled: options.env.ENABLE_QUANTUM_INFERENCE === 'true',
    walletList: options.env.QUANTUM_INFERENCE_WALLETS
  });
}

function installPrivateInference(app, {
  env, protectedRuntime, approvedHost, attestationClient, authenticated,
  complete = verifiedCompletion, collateralForQuote
}, {base, purpose, enabled: configured, walletList, models, routingPolicy, handoffPolicy, secondOpinion}) {
  const input = z.strictObject({prompt: z.string().trim().min(1).max(2000), consent: z.literal(true),
    ...(models?.length ? {model: z.enum(models)} : {}),
    ...(routingPolicy ? {sensitivity: sensitivityInput} : {}),
    ...(secondOpinion ? {retry: z.string().regex(/^[a-f0-9]{64}$/).optional()} : {})});
  const wallets = new Set((walletList || '').split(',').map(value => value.trim()).filter(Boolean));
  const enabled = configured && protectedRuntime && approvedHost &&
    Boolean(attestationClient && env.CONFIDENTIAL_READY === 'true' && env.PHALA_STARTUP_RECEIPT && wallets.size);
  let running = false;
  const authorized = (req, res, next) => authenticated(req, res, () => {
    if (!wallets.has(req.wallet)) return res.status(403).json({error: 'This wallet has no access to sealed inference.'});
    next();
  });

  app.get(base + '/status', authenticated, (req, res) => {
    res.set('Cache-Control', 'no-store').json({enabled: enabled && wallets.has(req.wallet), protocol: purpose, ...(models && {models: enabled && wallets.has(req.wallet) ? models : []})});
  });
  installSealedEndpoint(app, {
    base, enabled, authenticated: authorized, attestationClient, collateralForQuote,
    purpose, plaintextLimit: 8192, encryptedResponse: true,
    async accept(req, res, body, _descriptor, sealResponse) {
      const {prompt, model, sensitivity, retry} = input.parse(body);
      if (running) return res.status(429).json({error: 'A sealed inference request is already running.'});
      running = true;
      try {
        if (secondOpinion) {
          const result = await secondOpinion({prompt, retry, session: req.sessionHash,
            complete: inputs => complete({...inputs, env})});
          return res.set('Cache-Control', 'no-store').json(await sealResponse(result));
        }
        if (handoffPolicy) {
          const result = await runModelHandoff({prompt, env, complete, policy: handoffPolicy});
          return res.set('Cache-Control', 'no-store').json(await sealResponse(result));
        }
        const routing = routingPolicy && selectSensitivityRoute(prompt, sensitivity, routingPolicy);
        const selectedModel = routing?.model ?? model;
        const {answer, evidence} = await complete({env, ...(selectedModel && {model: selectedModel}), messages: [{role: 'user', content: prompt}]});
        if (evidence?.provider !== 'phala' || !evidence.receiptId) throw Error('Missing verified Phala evidence');
        return res.set('Cache-Control', 'no-store').json(await sealResponse({answer, evidence, ...(model && {model}), ...(routing && {routing})}));
      } catch {
        return res.status(503).json({error: 'A verified encrypted answer was unavailable.'});
      } finally {
        running = false;
      }
    }
  });
}
