import {randomBytes, randomUUID} from 'node:crypto';
import {z} from 'zod';
import {hash} from './security.mjs';
import {verifiedCompletion} from './phala-inference.mjs';
import {installSealedEndpoint} from './sealed-uploads.mjs';
import {inferenceReplayProtocol} from '../sealed-upload-crypto.mjs';

const base = '/api/inference-replay';
const idSchema = z.string().uuid();
const modelId = z.string().regex(/^[A-Za-z0-9._:/-]{1,120}$/);
const checkSchema = z.strictObject({
  key: z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,47}$/),
  type: z.enum(['text', 'number', 'boolean']),
  equals: z.boolean().optional()
}).refine(check => check.equals === undefined || check.type === 'boolean');
const captureSchema = z.strictObject({
  prompt: z.string().min(1).max(8000).refine(prompt => !!prompt.trim()),
  checks: z.array(checkSchema).min(1).max(8),
  consent: z.literal(true)
}).refine(({checks}) => new Set(checks.map(({key}) => key)).size === checks.length);

function assess(answer, checks) {
  const output = JSON.parse(answer);
  if (!output || Array.isArray(output) || typeof output !== 'object') throw Error('Expected a JSON object');
  return checks.map(({key, type, equals}) => {
    const value = Object.hasOwn(output, key) ? output[key] : undefined;
    const valid = type === 'text' ? typeof value === 'string' && !!value.trim()
      : type === 'number' ? Number.isFinite(value) : typeof value === 'boolean';
    return {value: valid ? value : undefined, passes: valid && (equals === undefined || value === equals)};
  });
}

export function summarizeReplay(baseline, candidate, checks) {
  const before = assess(baseline, checks);
  const after = assess(candidate, checks);
  return checks.map(({key}, index) => ({
    field: key,
    changed: before[index].value !== after[index].value,
    check: before[index].passes
      ? (after[index].passes ? 'passed-both' : 'started-failing')
      : (after[index].passes ? 'started-passing' : 'failed-both')
  }));
}

export async function installInferenceReplay(app, {
  db, storage, authenticated, env, protectedRuntime, approvedHost, attestationClient,
  infer = verifiedCompletion, sealedEndpoint = installSealedEndpoint
}) {
  const baseline = modelId.safeParse(env.INFERENCE_REPLAY_BASELINE_MODEL);
  const candidate = modelId.safeParse(env.INFERENCE_REPLAY_CANDIDATE_MODEL);
  const configured = Boolean(env.ENABLE_INFERENCE_REPLAY === 'true' && approvedHost &&
    protectedRuntime && attestationClient && baseline.success && candidate.success &&
    baseline.data !== candidate.data);
  const ready = () => Boolean(configured && env.CONFIDENTIAL_RUNTIME === 'phala' &&
    env.CONFIDENTIAL_READY === 'true' && env.PHALA_STARTUP_RECEIPT &&
    env.PHALA_AI_API_KEY && env.PHALA_MODEL);
  app.get(base + '/status', (_req, res) => res.set('Cache-Control', 'no-store').json({
    enabled: ready(),
    models: ready() ? {baseline: baseline.data, candidate: candidate.data} : null
  }));
  if (!configured) return;

  await db.query(`CREATE TABLE IF NOT EXISTS inference_replays (
    id TEXT PRIMARY KEY, owner TEXT NOT NULL, baseline TEXT NOT NULL, candidate TEXT NOT NULL,
    input_digest TEXT NOT NULL, state TEXT NOT NULL, summary TEXT, started BIGINT
  )`);
  await db.query('CREATE TABLE IF NOT EXISTS inference_replay_slots (scope TEXT PRIMARY KEY)');
  const owned = (id, wallet) => db.one('SELECT * FROM inference_replays WHERE id=? AND owner=?',
    [idSchema.parse(id), wallet]);
  const view = row => ({
    id: row.id, state: row.state, baseline: row.baseline, candidate: row.candidate,
    inputCommitment: row.input_digest, summary: row.summary ? JSON.parse(row.summary) : null
  });
  const reply = (res, row) => res.set('Cache-Control', 'no-store').json(view(row));
  const missing = res => res.status(404).json({error: 'Replay not found.'});
  const objectDigest = (id, before, after, input) => hash(JSON.stringify([id, before, after, input]));
  const unavailable = res => res.status(503).json({error: 'Verified replay models are unavailable.'});
  const erase = id => storage.remove(id);

  sealedEndpoint(app, {
    base, authenticated, attestationClient, enabled: true, ready,
    purpose: inferenceReplayProtocol, plaintextLimit: 48_000,
    async accept(req, res, body) {
      if (!ready()) return unavailable(res);
      const {prompt, checks} = captureSchema.parse(body);
      const id = randomUUID();
      const input = {prompt, checks, salt: randomBytes(32).toString('hex')};
      await storage.put(id, input);
      try {
        const row = await db.one(`INSERT INTO inference_replays
          (id,owner,baseline,candidate,input_digest,state) VALUES(?,?,?,?,?,'saved') RETURNING *`,
        [id, req.wallet, baseline.data, candidate.data, objectDigest(id, baseline.data, candidate.data, input)]);
        return res.status(201).set('Cache-Control', 'no-store').json(view(row));
      } catch (error) {
        await erase(id).catch(() => {});
        throw error;
      }
    }
  });
  app.get(base + '/:id', authenticated, async (req, res) => {
    const row = await owned(req.params.id, req.wallet);
    return row ? reply(res, row) : missing(res);
  });
  app.delete(base + '/:id', authenticated, async (req, res) => {
    const row = await owned(req.params.id, req.wallet);
    if (!row) return missing(res);
    const staleBefore = Date.now() - 10 * 60_000;
    const locked = await db.one(`UPDATE inference_replays SET state='deleting',summary=NULL
      WHERE id=? AND (state<>'running' OR started<?) RETURNING id`, [row.id, staleBefore]);
    if (!locked) return res.status(409).json({error: 'Replay is still running.'});
    await erase(row.id);
    await db.query('DELETE FROM inference_replays WHERE id=? AND owner=?', [row.id, req.wallet]);
    res.set('Cache-Control', 'no-store').status(204).end();
  });
  app.post(base + '/:id/run', authenticated, async (req, res) => {
    z.strictObject({consent: z.literal(true)}).parse(req.body);
    const row = await owned(req.params.id, req.wallet);
    if (!row) return missing(res);
    if (row.state !== 'saved') return reply(res, row);
    if (!ready() || baseline.data !== row.baseline || candidate.data !== row.candidate) return unavailable(res);
    const claim = await db.transaction(async tx => {
      const now = Date.now();
      const locked = await tx.one(`UPDATE inference_replays SET state='running',started=?
        WHERE id=? AND state='saved' RETURNING id`, [now, row.id]);
      if (!locked) return 'claimed';
      const scope = hash(JSON.stringify([req.wallet, Math.floor(now / 86400000)]));
      if (await tx.one('INSERT INTO inference_replay_slots(scope) VALUES(?) ON CONFLICT DO NOTHING RETURNING scope', [scope])) return 'ready';
      await tx.query("UPDATE inference_replays SET state='saved',started=NULL WHERE id=?", [row.id]);
      return 'limited';
    });
    if (claim === 'limited') return res.status(429).json({error: 'One replay per wallet per UTC day.'});
    if (claim === 'claimed') {
      const current = await owned(row.id, req.wallet);
      return current ? reply(res, current) : missing(res);
    }
    try {
      const input = await storage.get(row.id);
      if (objectDigest(row.id, row.baseline, row.candidate, input) !== row.input_digest) throw Error('Input commitment mismatch');
      const messages = [
        {role: 'system', content: 'Answer the request as one JSON object. Use the approved fields and scalar types. Do not wrap JSON in markdown. ' +
          JSON.stringify(input.checks.map(({key, type}) => ({key, type})))},
        {role: 'user', content: input.prompt}
      ];
      const before = await infer({env, model: row.baseline, messages});
      const after = await infer({env, model: row.candidate, messages});
      const receipts = [before.evidence, after.evidence].map(receipt => {
        if (receipt?.provider !== 'phala' || !/^[A-Za-z0-9_-]{1,200}$/.test(receipt.receiptId || '') ||
            !Number.isFinite(Date.parse(receipt.verifiedAt))) throw Error('Missing verified receipt');
        return {receiptId: receipt.receiptId, verifiedAt: receipt.verifiedAt};
      });
      if (receipts[0].receiptId === receipts[1].receiptId) throw Error('Replay receipts must be distinct');
      const summary = {fields: summarizeReplay(before.answer, after.answer, input.checks), receipts};
      await erase(row.id);
      const done = await db.one(`UPDATE inference_replays SET state='complete',summary=?
        WHERE id=? AND state='running' RETURNING *`, [JSON.stringify(summary), row.id]);
      return done ? reply(res, done) : missing(res);
    } catch {
      await db.query("UPDATE inference_replays SET state='failed' WHERE id=? AND state='running'", [row.id]);
      return res.status(422).json({error: 'Verified replay did not complete. No comparison was released.'});
    }
  });
}
