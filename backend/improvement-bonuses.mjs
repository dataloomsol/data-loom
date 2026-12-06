import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {hash} from './security.mjs';
import {unpaused} from './consent-ledger.mjs';
import {buildPayment, verifyPayment} from './settlement.mjs';

const base = '/api/improvement-bonuses';
const uuid = z.string().uuid();
const method = 'multinomial-naive-bayes-leave-one-source-out';
export const bonusTerms = 'Data Loom Model Improvement Bonus v1. The baseline uses the agreed buyer training set. The comparison adds the contributor version and scores both on the same private holdout. Qualification uses the attested accuracy delta rounded to 20 percentage points. This is a voluntary payment after qualification. 70% contributor, 30% platform. No download or standalone license is granted.';
const proposal = z.strictObject({
  benchmark:uuid, baseline:uuid, candidate:uuid,
  threshold:z.union([z.literal(20),z.literal(40),z.literal(60),z.literal(80),z.literal(100)]),
  price:z.number().int().min(10000).max(1000000000), consent:z.literal(true)
}).refine(body=>new Set([body.benchmark,body.baseline,body.candidate]).size===3);

export function qualifyingReport(document, agreement) {
  const report = document?.report;
  if (report?.format !== 'dataloom-data-ablation-v1' || report.study !== agreement.study ||
      report.method !== method || report.roundingPercentagePoints !== 20 ||
      report.benchmarkCommitment !== agreement.benchmarkCommitment ||
      !Array.isArray(report.differences) || report.differences.length !== 2 ||
      document.attestation?.reportData !== hash(JSON.stringify(report)) ||
      !document.attestation?.quote?.quote) return null;
  const candidate = report.differences.find(item=>item.dataset===agreement.candidate && item.commitment===agreement.candidateCommitment);
  const baseline = report.differences.find(item=>item.dataset===agreement.baseline && item.commitment===agreement.baselineCommitment);
  if (!baseline || !candidate || ![-100,-80,-60,-40,-20,0,20,40,60,80,100].includes(candidate.accuracyDeltaPoints)) return null;
  return {qualified:candidate.accuracyDeltaPoints>=agreement.threshold, delta:candidate.accuracyDeltaPoints,
    reportData:document.attestation.reportData};
}

export async function installImprovementBonuses(app, {db, env, enabled, payments, authenticated,
  build=buildPayment, verify=verifyPayment}) {
  await db.query(`CREATE TABLE IF NOT EXISTS improvement_bonuses (
    study TEXT PRIMARY KEY,buyer TEXT NOT NULL,contributor TEXT NOT NULL,agreement TEXT NOT NULL,
    accepted INTEGER NOT NULL DEFAULT 0,quote TEXT,signature TEXT UNIQUE
  )`);
  app.get(base+'/status',(_req,res)=>res.json({enabled,payments:enabled&&payments,terms:bonusTerms}));
  if (!enabled) return;
  const find = req => db.one('SELECT * FROM improvement_bonuses WHERE study=? AND (buyer=? OR contributor=?)',
    [uuid.parse(req.params.id),req.wallet,req.wallet]);
  const publishedResult = async row => {
    const stored = await db.one('SELECT document FROM ablation_results WHERE study=?',[row.study]);
    return stored && qualifyingReport(JSON.parse(stored.document),JSON.parse(row.agreement));
  };
  const describe = async row => ({...JSON.parse(row.agreement),buyer:row.buyer,contributor:row.contributor,
    accepted:Boolean(row.accepted),result:await publishedResult(row),hasCheckout:Boolean(row.quote),signature:row.signature});
  const unavailable = res => res.status(409).json({error:'This bonus is unavailable for that action.'});

  app.get(base,authenticated,async(req,res)=>{
    const {rows} = await db.query('SELECT * FROM improvement_bonuses WHERE buyer=? OR contributor=? ORDER BY study LIMIT 100',
      [req.wallet,req.wallet]);
    res.json({bonuses:await Promise.all(rows.map(describe))});
  });
  app.post(base,authenticated,async(req,res)=>{
    const {benchmark,baseline,candidate,threshold,price}=proposal.parse(req.body);
    const study=randomUUID();
    const created=await db.transaction(async tx=>{
      const list=[];
      for (const id of [benchmark,baseline,candidate]) {
        const version=await tx.one(`SELECT d.id,d.owner,d.commitment FROM datasets d WHERE d.id=? AND d.state='draft' AND ${unpaused}`,[id]);
        if (!version) return null;
        list.push(version);
      }
      const [holdout,training,source]=list;
      if (holdout.owner!==req.wallet || training.owner!==req.wallet || source.owner===req.wallet) return null;
      const agreement={study,benchmark,baseline,candidate,threshold,price,method,roundingPercentagePoints:20,
        benchmarkCommitment:holdout.commitment,baselineCommitment:training.commitment,candidateCommitment:source.commitment};
      await tx.query('INSERT INTO ablation_studies VALUES(?,?,?,?)',[study,req.wallet,JSON.stringify({benchmark,sources:[baseline,candidate]}),Date.now()]);
      for (const version of [holdout,training]) {
        await tx.query('INSERT INTO ablation_permissions VALUES(?,?,?,?)',[study,version.id,version.commitment,randomUUID()]);
      }
      return tx.one('INSERT INTO improvement_bonuses(study,buyer,contributor,agreement) VALUES(?,?,?,?) RETURNING *',
        [study,req.wallet,source.owner,JSON.stringify(agreement)]);
    });
    if (!created) return res.status(409).json({error:'Use your own private holdout and baseline drafts, plus a private draft shared by a different contributor.'});
    res.status(201).json(await describe(created));
  });
  app.post(base+'/:id/accept',authenticated,async(req,res)=>{
    z.strictObject({consent:z.literal(true)}).parse(req.body);
    const row=await find(req);
    if (!row || row.contributor!==req.wallet) return unavailable(res);
    const agreement=JSON.parse(row.agreement);
    const changed=await db.transaction(async tx=>{
      const locked=await tx.one('UPDATE improvement_bonuses SET accepted=accepted WHERE study=? RETURNING *',[row.study]);
      if (locked?.accepted) return locked;
      const permission=await tx.one(`INSERT INTO ablation_permissions(study,dataset,commitment,approval)
        SELECT ?,d.id,d.commitment,? FROM datasets d WHERE d.id=? AND d.owner=? AND d.commitment=? AND d.state='draft' AND ${unpaused}
        ON CONFLICT(study,dataset) DO UPDATE SET commitment=excluded.commitment,approval=excluded.approval RETURNING dataset`,
      [row.study,randomUUID(),agreement.candidate,req.wallet,agreement.candidateCommitment]);
      if (!permission) return null;
      return tx.one('UPDATE improvement_bonuses SET accepted=1 WHERE study=? RETURNING *',[row.study]);
    });
    return changed ? res.json(await describe(changed)) : unavailable(res);
  });
  app.post(base+'/:id/checkout',authenticated,async(req,res)=>{
    const {version}=z.strictObject({accept:z.literal(true),version:z.union([z.literal(0),z.literal(1)])}).parse(req.body);
    const row=await find(req);
    if (!payments || !row?.accepted || row.buyer!==req.wallet || row.signature) return unavailable(res);
    const send=value=>{
      const quote=JSON.parse(value);
      return quote.version===version ? res.json(quote) : unavailable(res);
    };
    if (row.quote) return send(row.quote);
    const result=await publishedResult(row);
    if (!result?.qualified) return unavailable(res);
    const quote={...await build({buyer:row.buyer,seller:row.contributor,platform:env.PLATFORM_WALLET,
      price:JSON.parse(row.agreement).price,id:row.study,commitment:result.reportData,license:bonusTerms,version,rpcUrl:env.SOLANA_RPC_URL}),version};
    const saved=await db.one('UPDATE improvement_bonuses SET quote=? WHERE study=? AND quote IS NULL RETURNING quote',[JSON.stringify(quote),row.study]);
    return send(saved?.quote ?? (await find(req)).quote);
  });
  app.post(base+'/:id/confirm',authenticated,async(req,res)=>{
    const {signature}=z.strictObject({signature:z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{80,90}$/)}).parse(req.body);
    const row=await find(req);
    if (!row || row.buyer!==req.wallet || !row.quote || (row.signature && row.signature!==signature)) return unavailable(res);
    if (row.signature) return res.json(await describe(row));
    try { await verify(signature,JSON.parse(row.quote).message,env.SOLANA_RPC_URL); }
    catch { return res.status(409).json({error:'Payment is pending or its finalized transaction does not match this bonus.'}); }
    const saved=await db.one('UPDATE improvement_bonuses SET signature=? WHERE study=? AND signature IS NULL RETURNING *',[signature,row.study]);
    const current=saved ?? await find(req);
    return current?.signature===signature ? res.json(await describe(current)) : unavailable(res);
  });
}
