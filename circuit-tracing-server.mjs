import {fileURLToPath} from 'node:url';
import express from 'express';
import {DstackClient} from '@phala/dstack-sdk';
import {openDb} from './backend/db.mjs';
import {installAuth} from './backend/auth.mjs';
import {installPrivateCircuitTracing} from './backend/private-circuit-tracing.mjs';

const env = process.env;
const origin = new URL(env.APP_ORIGIN);
if (origin.protocol !== 'https:' || origin.origin !== env.APP_ORIGIN) throw Error('Set the exact HTTPS trace origin.');
const attestationClient = new DstackClient('/var/run/dstack.sock');
const info = await attestationClient.info();
const approvedHost = Boolean(info.compose_hash && info.compose_hash === env.CONFIDENTIAL_APPROVED_COMPOSE);
const db = await openDb({DATA_DIR: '/trace-state'});
const app = express();
app.disable('x-powered-by');
app.use((_req, res, next) => {
  res.set({
    'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'same-origin', 'Strict-Transport-Security': 'max-age=31536000'
  });
  next();
});
const rate = new Map();
app.use('/api', (req, res, next) => {
  if (req.method === 'POST' && req.get('origin') !== origin.origin) return res.status(403).json({error: 'Origin not allowed.'});
  const time = Math.floor(Date.now() / 60_000);
  const entry = rate.get(req.ip);
  const record = entry?.time === time ? entry : {time, count: 0};
  if (rate.size >= 4096 && !entry) {
    for (const [ip, old] of rate) if (old.time !== time) rate.delete(ip);
    if (rate.size >= 4096) return res.status(429).json({error: 'Try again shortly.'});
  }
  rate.set(req.ip, record);
  if (++record.count > 120) return res.status(429).json({error: 'Try again shortly.'});
  next();
});
app.use(express.json({limit: '20kb'}));
const authenticated = installAuth(app, db, origin.origin);
app.get('/api/attestation', async (req, res) => {
  const nonce = req.query.nonce;
  if (typeof nonce !== 'string' || !/^[a-f0-9]{64}$/.test(nonce)) {
    return res.status(400).json({error: 'A fresh 32-byte hex nonce is required.'});
  }
  res.json({quote: await attestationClient.getQuote(Buffer.from(nonce, 'hex')),
    appId: info.app_id, composeHash: info.compose_hash, approvedHost});
});
installPrivateCircuitTracing(app, {env, approvedHost, authenticated, attestationClient});
app.use('/api', (_req, res) => res.status(404).json({error: 'API route not found.'}));
app.use(express.static(fileURLToPath(new URL('./dist-circuit/', import.meta.url)), {index: 'circuit-tracing.html'}));
app.use((error, _req, res, _next) => {
  const invalid = error.name === 'ZodError' || error.type?.startsWith('entity.');
  res.status(invalid ? 400 : 503).json({error: invalid ? 'Invalid request.' : 'The tracing service is unavailable.'});
});
app.listen(Number(env.PORT || 9200), '0.0.0.0');
