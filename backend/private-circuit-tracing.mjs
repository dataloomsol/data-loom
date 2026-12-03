import {request} from 'node:http';
import {isAbsolute} from 'node:path';
import {z} from 'zod';
import {installSealedEndpoint} from './sealed-uploads.mjs';
import {circuitProtocol, circuitResultProtocol, hex, quoteBinding} from '../sealed-upload-crypto.mjs';

const base = '/api/private-circuit-tracing';
const model = 'google/gemma-2-2b-it';
const scope = 'first-three-continuation-tokens';
const input = z.strictObject({prompt: z.string().trim().min(1).max(512), consent: z.literal(true)});
const output = z.strictObject({
  model: z.literal(model),
  scope: z.literal(scope),
  features: z.array(z.strictObject({
    layer: z.number().int().min(0).max(25),
    feature: z.number().int().min(0).max(16383),
    relativeInfluence: z.enum(['high', 'medium', 'low'])
  })).max(5)
}).refine(value => new Set(value.features.map(({layer, feature}) => layer + ':' + feature)).size === value.features.length);

function callWorker(socketPath, path, body, timeout) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const signal = AbortSignal.timeout(timeout);
    const req = request({
      socketPath, path, signal, method: data === undefined ? 'GET' : 'POST',
      headers: data === undefined ? {} : {'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data)}
    }, response => {
      if (response.statusCode !== 200) {
        response.destroy();
        reject(Error('Private tracing worker unavailable'));
        return;
      }
      const parts = [];
      let length = 0;
      response.on('data', part => {
        length += part.length;
        if (length > 4096) {
          response.destroy();
          reject(Error('Invalid tracing response'));
        } else parts.push(part);
      });
      response.on('error', reject);
      response.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(parts).toString('utf8')));
        } catch (error) {
          reject(error);
        }
      });
    });
    req.on('error', reject);
    req.end(data);
  });
}

export function installPrivateCircuitTracing(app, {
  env, approvedHost, authenticated, attestationClient, worker = callWorker, collateralForQuote
}) {
  const socket = env.CIRCUIT_TRACING_SOCKET || '';
  const configured = env.ENABLE_PRIVATE_CIRCUIT_TRACING === 'true' && approvedHost &&
    !!attestationClient && isAbsolute(socket);
  let running = false;

  async function ready() {
    if (!configured) return false;
    try {
      const health = await worker(socket, '/health', undefined, 1500);
      return health?.ready === true && health.model === model && health.scope === scope;
    } catch {
      return false;
    }
  }

  app.get(base + '/status', async (_req, res) => {
    res.json({enabled: await ready(), model, scope, protocol: circuitProtocol, busy: running});
  });

  installSealedEndpoint(app, {
    base, purpose: circuitProtocol, plaintextLimit: 4096, enabled: configured,
    authenticated, attestationClient, collateralForQuote, ready,
    async accept(_req, res, body, descriptor) {
      const {prompt} = input.parse(body);
      if (running) return res.status(429).json({error: 'A private trace is already running. Try again shortly.'});
      running = true;
      try {
        const result = output.parse(await worker(socket, '/trace', {prompt}, 120_000));
        const report = {format: circuitResultProtocol, id: descriptor.id, ...result};
        const reportBytes = new TextEncoder().encode(JSON.stringify(report));
        const reportData = await quoteBinding(reportBytes, circuitResultProtocol);
        const quote = (await attestationClient.getQuote(Buffer.from(reportData)))?.quote;
        if (typeof quote !== 'string' || !/^(?:[a-f0-9]{2}){1,32768}$/i.test(quote)) throw Error('Result quote unavailable');
        return res.json({report, attestation: {reportData: hex(reportData), quote: quote.toLowerCase()}});
      } catch {
        return res.status(503).json({error: 'No attested trace summary was available. Try again with a short prompt.'});
      } finally {
        running = false;
      }
    }
  });
}
