import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {hash, validWallet} from './security.mjs';
import {unpaused} from './consent-ledger.mjs';
import {hex, quoteBinding} from '../sealed-upload-crypto.mjs';

const base = '/api/data-swaps';
const day = 86400000;
const uuid = z.string().uuid();
const maxRows = 10000;
const terms = 'Private Data Swap v1. Each party may download only the new rows from the other submitted version during the agreed access period. Internal evaluation only. No redistribution, training, or resale. Each owner retains ownership. Copies already downloaded cannot be recalled.';
const threshold = z.number().int().min(5).max(maxRows);
const proposal = z.strictObject({
  partner:z.string().refine(validWallet), dataset:uuid,
  identifier:z.string().trim().min(1).max(100),
  minForRequester:threshold,minForPartner:threshold,
  days:z.number().int().min(1).max(30),consent:z.literal(true)
});
const optIn = z.strictObject({consent:z.literal(true)});
const rowsSchema = z.array(z.record(z.string(),z.json())).min(1).max(maxRows);

export function compareSwap(first, second, identifier) {
  function index(input) {
    const entries = new Map();
    for (const row of input) {
      const value = Object.hasOwn(row,identifier) ? row[identifier] : null;
      if (typeof value !== 'string' || !value.trim() || value.length > 160) throw Error('Use non-empty string identifiers up to 160 characters.');
      const id = value.normalize('NFC').trim();
      if (entries.has(id)) throw Error('Dataset identifiers must be distinct.');
      entries.set(id,row);
    }
    return entries;
  }
  const a=index(first), b=index(second);
  return {
    forRequester:[...b].filter(([id])=>!a.has(id)).map(([,row])=>row),
    forPartner:[...a].filter(([id])=>!b.has(id)).map(([,row])=>row)
  };
}

export async function installDataSwaps(app,{db,storage,authenticated,env,approvedHost,attestationClient}) {
  const enabled=Boolean(approvedHost && attestationClient && env.CONFIDENTIAL_RUNTIME==='phala');
  app.get(base+'/status',(_req,res)=>res.json({enabled,maxRows,terms}));
  if (!enabled) return;
  await db.query(`CREATE TABLE IF NOT EXISTS data_swaps (
    id TEXT PRIMARY KEY,requester TEXT NOT NULL,partner TEXT NOT NULL,
    dataset_a TEXT NOT NULL,commitment_a TEXT NOT NULL,dataset_b TEXT,commitment_b TEXT,
    rules TEXT NOT NULL,review_until BIGINT NOT NULL,report TEXT,
    approve_a INTEGER NOT NULL DEFAULT 0,approve_b INTEGER NOT NULL DEFAULT 0,
    access_until BIGINT,closed INTEGER NOT NULL DEFAULT 0
  )`);
  await db.query(`CREATE TABLE IF NOT EXISTS data_swap_comparisons (
    pair TEXT PRIMARY KEY,swap TEXT UNIQUE NOT NULL
  )`);
  const visible=(req)=>db.one('SELECT * FROM data_swaps WHERE id=? AND (requester=? OR partner=?)',
    [uuid.parse(req.params.id),req.wallet,req.wallet]);
  const source=(client,id,owner)=>client.one(`SELECT d.id,d.commitment,d.fingerprint FROM datasets d WHERE d.id=? AND d.owner=?
    AND d.state='draft' AND ${unpaused} AND NOT EXISTS (SELECT 1 FROM data_recalls r WHERE r.dataset=d.id)
    AND NOT EXISTS (SELECT 1 FROM data_royalties r WHERE r.derivative=d.id)`,[id,owner]);
  const versions=async(client,row)=>{
    const [a,b]=await Promise.all([source(client,row.dataset_a,row.requester),source(client,row.dataset_b,row.partner)]);
    return a?.commitment===row.commitment_a && b?.commitment===row.commitment_b ? [a,b] : null;
  };
  async function differences(row) {
    const objects=await Promise.all([storage.get(row.dataset_a),storage.get(row.dataset_b)]);
    if (objects.some((value,index)=>!value?.salt || hash(value.salt+'\n'+value.content)!==[row.commitment_a,row.commitment_b][index])) {
      throw Error('The saved versions could not be verified.');
    }
    const [a,b]=objects.map(value=>rowsSchema.parse(JSON.parse(value.content)));
    return compareSwap(a,b,JSON.parse(row.rules).identifier);
  }
  const conflict=res=>res.status(409).json({error:'This swap is unavailable for that action.'});
  const withinReview=row=>row && !row.closed && Number(row.review_until)>Date.now();
  const describe=row=>({
    id:row.id,requester:row.requester,partner:row.partner,datasetA:row.dataset_a,datasetB:row.dataset_b,
    rules:JSON.parse(row.rules),reviewUntil:Number(row.review_until),report:row.report&&JSON.parse(row.report).report,
    approvedA:Boolean(row.approve_a),approvedB:Boolean(row.approve_b),closed:Boolean(row.closed),
    accessUntil:row.access_until==null?null:Number(row.access_until),terms
  });

  app.get(base,authenticated,async(req,res)=>{
    const {rows}=await db.query('SELECT * FROM data_swaps WHERE requester=? OR partner=? ORDER BY review_until DESC LIMIT 100',[req.wallet,req.wallet]);
    res.json({swaps:rows.map(describe)});
  });
  app.post(base,authenticated,async(req,res)=>{
    const {dataset,partner,consent,...rules}=proposal.parse(req.body);
    if (partner===req.wallet) return res.status(400).json({error:'Choose a different contributor wallet.'});
    const version=await source(db,dataset,req.wallet);
    if (!version) return conflict(res);
    const row=await db.one(`INSERT INTO data_swaps(id,requester,partner,dataset_a,commitment_a,rules,review_until)
      VALUES(?,?,?,?,?,?,?) RETURNING *`,[randomUUID(),req.wallet,partner,dataset,version.commitment,JSON.stringify(rules),Date.now()+7*day]);
    res.status(201).json(describe(row));
  });
  app.post(base+'/:id/join',authenticated,async(req,res)=>{
    const {dataset}=z.strictObject({dataset:uuid,consent:z.literal(true)}).parse(req.body);
    const row=await visible(req);
    if (!withinReview(row) || row.partner!==req.wallet || row.dataset_b) return conflict(res);
    const version=await source(db,dataset,req.wallet);
    if (!version) return conflict(res);
    const joined=await db.one(`UPDATE data_swaps SET dataset_b=?,commitment_b=?
      WHERE id=? AND dataset_b IS NULL AND closed=0 AND review_until>? RETURNING *`,
    [dataset,version.commitment,row.id,Date.now()]);
    return joined ? res.json(describe(joined)) : conflict(res);
  });
  app.post(base+'/:id/check',authenticated,async(req,res)=>{
    optIn.parse(req.body);
    const row=await visible(req);
    if (!withinReview(row) || !row.dataset_b) return conflict(res);
    if (row.report) return res.json(describe(row));
    const inputs=await versions(db,row);
    if (!inputs) return conflict(res);
    let delta;
    try { delta=await differences(row); }
    catch { return res.status(422).json({error:'Both saved versions must contain valid JSON rows with distinct string identifiers.'}); }
    const rules=JSON.parse(row.rules);
    const report={format:'dataloom-data-swap-v1',swap:row.id,commitmentA:row.commitment_a,commitmentB:row.commitment_b,
      rules,termsHash:hash(terms),requesterThresholdMet:delta.forRequester.length>=rules.minForRequester,
      partnerThresholdMet:delta.forPartner.length>=rules.minForPartner};
    const reportData=await quoteBinding(new TextEncoder().encode(JSON.stringify(report)),report.format);
    let proof;
    try { proof=await attestationClient.getQuote(Buffer.from(reportData)); }
    catch { return res.status(503).json({error:'Swap attestation unavailable.'}); }
    if (!proof?.quote) return res.status(503).json({error:'Swap attestation unavailable.'});
    const pair=hash(JSON.stringify(inputs.map(input=>input.fingerprint||input.commitment).sort()));
    const saved=await db.transaction(async tx=>{
      const current=await tx.one('UPDATE data_swaps SET id=id WHERE id=? RETURNING *',[row.id]);
      if (!withinReview(current) || !await versions(tx,current)) return null;
      if (current.report) return current;
      const budget=await tx.one('INSERT INTO data_swap_comparisons(pair,swap) VALUES(?,?) ON CONFLICT DO NOTHING RETURNING pair',[pair,row.id]);
      if (!budget) return null;
      return tx.one('UPDATE data_swaps SET report=? WHERE id=? RETURNING *',
        [JSON.stringify({report,attestation:{reportData:hex(reportData),quote:proof.quote}}),row.id]);
    });
    return saved ? res.json(describe(saved)) : res.status(409).json({error:'The approved versions changed or this dataset pair already released a check.'});
  });
  app.get(base+'/:id/receipt',authenticated,async(req,res)=>{
    const row=await visible(req);
    if (!row?.report) return res.sendStatus(404);
    res.set('Cache-Control','no-store').json(JSON.parse(row.report));
  });
  app.post(base+'/:id/approve',authenticated,async(req,res)=>{
    optIn.parse(req.body);
    const row=await visible(req);
    if (!row) return res.sendStatus(404);
    const saved=await db.transaction(async tx=>{
      const current=await tx.one('UPDATE data_swaps SET id=id WHERE id=? RETURNING *',[row.id]);
      if (current?.access_until && !current.closed) return current;
      if (!withinReview(current) || !current.report || !await versions(tx,current)) return null;
      const {report}=JSON.parse(current.report);
      if (!report.requesterThresholdMet || !report.partnerThresholdMet) return null;
      const a=current.requester===req.wallet||Boolean(current.approve_a);
      const b=current.partner===req.wallet||Boolean(current.approve_b);
      return tx.one('UPDATE data_swaps SET approve_a=?,approve_b=?,access_until=? WHERE id=? RETURNING *',
        [Number(a),Number(b),a&&b?Date.now()+report.rules.days*day:null,row.id]);
    });
    return saved ? res.json(describe(saved)) : conflict(res);
  });
  app.post(base+'/:id/close',authenticated,async(req,res)=>{
    optIn.parse(req.body);
    const row=await visible(req);
    if (!row) return res.sendStatus(404);
    const closed=await db.one('UPDATE data_swaps SET closed=1 WHERE id=? AND access_until IS NULL RETURNING id',[row.id]);
    return closed ? res.json({closed:true}) : conflict(res);
  });
  app.get(base+'/:id/download',authenticated,async(req,res)=>{
    const row=await visible(req);
    if (!row || row.closed || !row.access_until || Number(row.access_until)<=Date.now() || !await versions(db,row)) return res.sendStatus(404);
    const result=await differences(row);
    const current=await visible(req);
    if (!current || current.closed || Number(current.access_until)<=Date.now() || !await versions(db,current)) return res.sendStatus(404);
    const requester=row.requester===req.wallet;
    res.set({'Cache-Control':'no-store','Content-Disposition':`attachment; filename="swap-${row.id}.json"`})
      .json({records:requester?result.forRequester:result.forPartner,sourceVersion:requester?row.dataset_b:row.dataset_a,terms});
  });
}
