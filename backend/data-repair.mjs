import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {unpaused} from './consent-ledger.mjs';
import {installSealedEndpoint} from './sealed-uploads.mjs';
import {dataRepairProtocol} from '../sealed-upload-crypto.mjs';

const base = '/api/data-repair';
const minimum = 5;
const fields = {
  totalCents: {label:'Invoice total', value:z.number().int().nonnegative().max(1e12)},
  currency: {label:'Currency code', value:z.string().regex(/^[A-Z]{3}$/)},
  invoiceDate: {label:'Invoice date', value:z.iso.date()},
};
const expected = z.strictObject(Object.fromEntries(Object.entries(fields).map(([key, {value}]) => [key, value])));
const observed = expected.partial();
const payload = z.strictObject({
  dataset:z.string().uuid(), consent:z.literal(true),
  cases:z.array(z.strictObject({
    id:z.string().trim().min(1).max(100),
    expected, observed,
  })).min(minimum).max(100),
}).refine(data => new Set(data.cases.map(row => row.id)).size === data.cases.length);
const authorization = z.literal(true);
const releaseSchema = z.strictObject({consent:authorization});
const idSchema = z.string().uuid();
const scope = `d.id=? AND d.owner<>? AND ${unpaused}
  AND EXISTS (SELECT 1 FROM licenses l WHERE l.dataset=d.id AND l.buyer=?)`;

export function buildRepairBrief(cases) {
  const rows = [];
  for (const [key, {label}] of Object.entries(fields)) {
    for (const kind of ['missing', 'incorrect']) {
      const count = cases.reduce((total, row) => {
        const value = row.observed[key];
        return total + Number(kind === 'missing' ? value === undefined : value !== undefined && value !== row.expected[key]);
      }, 0);
      if (count < minimum) continue;
      rows.push({
        field:key, kind, frequency:count >= 20 ? '20+' : count >= 10 ? '10–19' : '5–9',
        request:kind === 'missing'
          ? `Add labeled examples where ${label.toLowerCase()} is present but difficult to extract.`
          : `Add labeled examples that distinguish the correct ${label.toLowerCase()} from plausible alternatives.`,
      });
    }
  }
  return rows;
}

export async function installDataRepair(app, {
  db, authenticated, env, protectedRuntime, approvedHost, attestationClient,
  sealedEndpoint = installSealedEndpoint,
}) {
  const enabled = Boolean(env.ENABLE_DATA_REPAIR === 'true' && env.CONFIDENTIAL_RUNTIME === 'phala' &&
    protectedRuntime && approvedHost && attestationClient);
  app.get(base + '/status', (_req, res) => res.json({
    enabled, format:'invoice-extraction-v1', minimumCasesPerPattern:minimum, maxCases:100,
  }));
  if (!enabled) return;

  await db.query(`CREATE TABLE IF NOT EXISTS data_repair_briefs (
    id TEXT PRIMARY KEY, dataset TEXT NOT NULL, buyer TEXT NOT NULL, contributor TEXT NOT NULL,
    patterns TEXT NOT NULL, state TEXT NOT NULL, created BIGINT NOT NULL, UNIQUE(dataset,buyer)
  )`);
  const eligible = (dataset, wallet) => db.one(`SELECT id,owner FROM datasets d WHERE ${scope}`,
    [dataset,wallet,wallet]);
  const safe = row => ({id:row.id, dataset:row.dataset, state:row.state, patterns:JSON.parse(row.patterns)});
  const noStore = res => res.set('Cache-Control','no-store');
  const missing = res => res.status(404).json({error:'Repair brief not found.'});

  sealedEndpoint(app, {
    base, enabled, authenticated, attestationClient, purpose:dataRepairProtocol, plaintextLimit:100_000,
    async accept(req, res, body) {
      const data = payload.parse(body);
      const dataset = await eligible(data.dataset,req.wallet);
      if (!dataset) return res.status(404).json({error:'An active licensed dataset is required.'});
      const patterns = buildRepairBrief(data.cases);
      if (!patterns.length) return noStore(res).status(422).json({error:'No pattern met the minimum release threshold.'});
      const row = await db.one(`INSERT INTO data_repair_briefs
        (id,dataset,buyer,contributor,patterns,state,created) VALUES(?,?,?,?,?,'draft',?)
        ON CONFLICT(dataset,buyer) DO NOTHING RETURNING *`,
        [randomUUID(),dataset.id,req.wallet,dataset.owner,JSON.stringify(patterns),Date.now()]);
      if (!row) return res.status(409).json({error:'A brief already exists for this dataset version.'});
      return noStore(res).status(201).json(safe(row));
    },
  });
  app.get(base + '/inbox', authenticated, async (req, res) => {
    const result = await db.query(`SELECT * FROM data_repair_briefs
      WHERE contributor=? AND state='released' ORDER BY created DESC LIMIT 50`,[req.wallet]);
    noStore(res).json(result.rows.map(safe));
  });
  app.get(base + '/:id', authenticated, async (req, res) => {
    const row = await db.one(`SELECT * FROM data_repair_briefs WHERE id=? AND
      (buyer=? OR (contributor=? AND state='released'))`,
      [idSchema.parse(req.params.id),req.wallet,req.wallet]);
    return row ? noStore(res).json(safe(row)) : missing(res);
  });
  app.post(base + '/:id/release', authenticated, async (req, res) => {
    releaseSchema.parse(req.body);
    const id = idSchema.parse(req.params.id);
    const row = await db.one('SELECT * FROM data_repair_briefs WHERE id=? AND buyer=?',[id,req.wallet]);
    if (!row) return missing(res);
    if (row.state === 'released') return noStore(res).json(safe(row));
    const released = await db.one(`UPDATE data_repair_briefs SET state='released'
      WHERE id=? AND buyer=? AND state='draft' AND EXISTS
        (SELECT 1 FROM datasets d WHERE ${scope} AND d.owner=?) RETURNING *`,
      [id,req.wallet,row.dataset,req.wallet,req.wallet,row.contributor]);
    if (released) return noStore(res).json(safe(released));
    const current = await db.one("SELECT * FROM data_repair_briefs WHERE id=? AND buyer=? AND state='released'",[id,req.wallet]);
    return current ? noStore(res).json(safe(current))
      : res.status(409).json({error:'Dataset access changed. This draft was not released.'});
  });
  app.delete(base + '/:id', authenticated, async (req, res) => {
    const id = idSchema.parse(req.params.id);
    const removed = await db.one("DELETE FROM data_repair_briefs WHERE id=? AND buyer=? AND state='draft' RETURNING id",[id,req.wallet]);
    return removed ? noStore(res).status(204).end() : missing(res);
  });
}
