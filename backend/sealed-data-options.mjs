import {randomBytes, randomUUID} from 'node:crypto';
import {z} from 'zod';
import {assessCommission} from './data-commissions.mjs';
import {hash, validWallet} from './security.mjs';
import {installSealedEndpoint} from './sealed-uploads.mjs';
import {buildPayment, checkMainnet, rpcClient, verifyPayment} from './settlement.mjs';

const base = '/api/sealed-data-options';
const purpose = 'dataloom-data-option-delivery-xwing-v1';
const license = 'Internal evaluation only. No resale, redistribution, or training. Contributor retains ownership.';
const terms = 'The option fee is separate and nonrefundable. It reserves the right to purchase a qualifying delivery at the locked price. Both payments split 70% to the contributor and 30% to Data Loom. Prepare each checkout before its deadline. A transaction prepared in time may settle while its Solana blockhash remains valid.';
const uuid = z.string().uuid();
const field = z.string().trim().min(1).max(100);
const price = z.number().int().min(10000).max(1_000_000_000);
const offer = z.strictObject({
  buyer: z.string().refine(validWallet),
  title: z.string().trim().min(3).max(120),
  recordIdField: field, categoryField: field,
  quotas: z.array(z.strictObject({category:field, minimum:z.number().int().min(1).max(10000)})).min(1).max(30),
  fee: price, price,
  reserveBy: z.number().int(), exerciseBy: z.number().int(),
  accept: z.literal(true)
}).refine(item => item.fee < item.price && item.recordIdField !== item.categoryField &&
  new Set(item.quotas.map(q => q.category.normalize('NFC').toLowerCase())).size === item.quotas.length &&
  item.quotas.reduce((sum,q) => sum+q.minimum,0) <= 10000);
const delivery = z.strictObject({id:uuid, records:z.array(z.record(z.string(),z.json())).min(1).max(10000)});
const checkout = z.strictObject({accept:z.literal(true),version:z.union([z.literal(0),z.literal(1)])});
const proof = z.strictObject({signature:z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{80,90}$/)});
const phase = z.enum(['reserve','exercise']);
const digestDelivery = (id,salt,records) => hash(JSON.stringify([id,salt,records]));

async function canReplaceQuote(rpc, quote, buyer) {
  await checkMainnet(rpc);
  if (!Number.isSafeInteger(quote.quoteSlot) || !Number.isSafeInteger(quote.lastValidBlockHeight) ||
      await rpc('getBlockHeight',[{commitment:'finalized'}]) <= quote.lastValidBlockHeight ||
      await rpc('getFirstAvailableBlock') > quote.quoteSlot) return false;
  let before;
  for (let page=0;page<10;page++) {
    const history=await rpc('getSignaturesForAddress',[buyer,{commitment:'finalized',limit:100,before}]);
    for (const entry of history) {
      if (entry.slot < quote.quoteSlot) return true;
      // A finalized success with this unique memo needs signature recovery, never another charge.
      if (!entry.err && entry.memo?.includes('DataLoom:v1:'+quote.reference+':')) return false;
    }
    if (history.length<100) return true;
    before=history.at(-1).signature;
  }
  return false;
}

export async function installSealedDataOptions(app,{
  db,storage,env,approvedHost,attestationClient,payments,authenticated,
  build=buildPayment,verify=verifyPayment,collateralForQuote,rpc=rpcClient(env.SOLANA_RPC_URL)
}){
  const enabled=Boolean(approvedHost && attestationClient && env.CONFIDENTIAL_RUNTIME==='phala');
  app.get(base+'/status',(_req,res)=>res.json({enabled,payments:Boolean(enabled && payments),terms,license}));
  if (!enabled) return;
  await db.query(`CREATE TABLE IF NOT EXISTS sealed_data_options (
    id TEXT PRIMARY KEY, buyer TEXT NOT NULL, contributor TEXT NOT NULL, spec TEXT NOT NULL,
    state TEXT NOT NULL, delivery TEXT, commitment TEXT, report TEXT, created BIGINT NOT NULL
  )`);
  await db.query(`CREATE TABLE IF NOT EXISTS sealed_data_option_quotes (
    option_id TEXT NOT NULL, phase TEXT NOT NULL, quote TEXT NOT NULL, signature TEXT UNIQUE,
    PRIMARY KEY(option_id,phase)
  )`);
  const conflict=res=>res.status(409).json({error:'This option no longer allows that action.'});
  const get=req=>db.one('SELECT * FROM sealed_data_options WHERE id=? AND (buyer=? OR contributor=?)',
    [uuid.parse(req.params.id),req.wallet,req.wallet]);
  const describe=row=>({...JSON.parse(row.spec),id:row.id,buyer:row.buyer,contributor:row.contributor,
    state:row.state,commitment:row.commitment,report:row.report && JSON.parse(row.report)});
  const stages={
    reserve:{initial:'offered',pending:'reserving',paid:'reserved',deadline:'reserveBy',amount:'fee'},
    exercise:{initial:'qualified',pending:'exercising',paid:'licensed',deadline:'exerciseBy',amount:'price'}
  };

  app.get(base,authenticated,async(req,res)=>{
    const {rows}=await db.query('SELECT * FROM sealed_data_options WHERE buyer=? OR contributor=? ORDER BY created DESC LIMIT 100',[req.wallet,req.wallet]);
    res.json({options:rows.map(describe)});
  });
  app.post(base,authenticated,async(req,res)=>{
    const {buyer,accept,...spec}=offer.parse(req.body);
    const now=Date.now();
    if (buyer===req.wallet || spec.reserveBy<=now || spec.exerciseBy<=spec.reserveBy || spec.exerciseBy>now+366*86400000)
      return res.status(422).json({error:'Choose a different buyer and ordered future deadlines within one year.'});
    const row=await db.one(`INSERT INTO sealed_data_options(id,buyer,contributor,spec,state,created)
      VALUES(?,?,?,?,'offered',?) RETURNING *`,[randomUUID(),buyer,req.wallet,JSON.stringify(spec),now]);
    res.status(201).json(describe(row));
  });

  installSealedEndpoint(app,{base:base+'/delivery',purpose,enabled,authenticated,attestationClient,
    collateralForQuote,plaintextLimit:512*1024,async accept(req,res,body){
      const {id,records}=delivery.parse(body);
      const row=await db.one("SELECT * FROM sealed_data_options WHERE id=? AND contributor=? AND state='reserved'",[id,req.wallet]);
      if (!row) return conflict(res);
      const spec=JSON.parse(row.spec);
      if (Date.now()>=spec.exerciseBy) return conflict(res);
      const report=assessCommission(records,spec);
      if (!report.passed) return res.json({report:{passed:false}});
      const object=randomUUID();
      const salt=randomBytes(32).toString('hex');
      const commitment=digestDelivery(id,salt,records);
      let saved;
      try {
        await storage.put(object,{records,salt});
        if (Date.now()<spec.exerciseBy) {
          saved=await db.one(`UPDATE sealed_data_options SET state='qualified',delivery=?,commitment=?,report=?
            WHERE id=? AND state='reserved' RETURNING *`,[object,commitment,JSON.stringify(report),id]);
        }
      } finally {
        if (!saved) await Promise.resolve().then(()=>storage.remove(object)).catch(()=>{});
      }
      return saved ? res.json(describe(saved)) : conflict(res);
    }
  });

  app.post(base+'/:id/:phase/checkout',authenticated,async(req,res)=>{
    const kind=phase.parse(req.params.phase),stage=stages[kind];
    const {version}=checkout.parse(req.body);
    const row=await get(req);
    if (!row || row.buyer!==req.wallet || ![stage.initial,stage.pending].includes(row.state)) return conflict(res);
    if (!payments) return res.status(503).json({error:'Option payments are unavailable.'});
    const spec=JSON.parse(row.spec);
    const previous=await db.one('SELECT quote,signature FROM sealed_data_option_quotes WHERE option_id=? AND phase=?',[row.id,kind]);
    const existing=previous && JSON.parse(previous.quote);
    if (existing && await rpc('getBlockHeight',[{commitment:'confirmed'}])<=existing.lastValidBlockHeight) {
      return existing.version===version ? res.json(existing) : conflict(res);
    }
    if (previous?.signature || Date.now()>=spec[stage.deadline]) return conflict(res);
    if (existing && !await canReplaceQuote(rpc,existing,row.buyer))
      return res.status(409).json({error:'An earlier payment may still settle. Wait or verify its transaction signature.'});
    const reference=existing?.reference || randomUUID();
    const binding=hash(JSON.stringify([row.id,kind,row.buyer,row.contributor,spec,kind==='exercise'?row.commitment:null]));
    const quote={...await build({buyer:row.buyer,seller:row.contributor,platform:env.PLATFORM_WALLET,
      price:spec[stage.amount],id:reference,commitment:binding,license:terms+' '+license,version,rpcUrl:env.SOLANA_RPC_URL}),reference,version};
    const saved=await db.transaction(async tx=>{
      if (Date.now()>=spec[stage.deadline]) return null;
      const locked=await tx.one('UPDATE sealed_data_options SET state=state WHERE id=? AND state=? RETURNING id',[row.id,row.state]);
      if (!locked) return null;
      const result=previous
        ? await tx.one(`UPDATE sealed_data_option_quotes SET quote=? WHERE option_id=? AND phase=? AND quote=?
            AND signature IS NULL RETURNING quote`,[JSON.stringify(quote),row.id,kind,previous.quote])
        : await tx.one(`INSERT INTO sealed_data_option_quotes(option_id,phase,quote)
            VALUES(?,?,?) ON CONFLICT DO NOTHING RETURNING quote`,[row.id,kind,JSON.stringify(quote)]);
      if (result) await tx.query('UPDATE sealed_data_options SET state=? WHERE id=?',[stage.pending,row.id]);
      return result;
    });
    return saved ? res.json(quote) : conflict(res);
  });

  app.post(base+'/:id/:phase/confirm',authenticated,async(req,res)=>{
    const kind=phase.parse(req.params.phase),stage=stages[kind];
    const {signature}=proof.parse(req.body);
    const row=await get(req);
    if (!row || row.buyer!==req.wallet) return conflict(res);
    const existing=await db.one('SELECT quote,signature FROM sealed_data_option_quotes WHERE option_id=? AND phase=?',[row.id,kind]);
    if (!existing || (existing.signature && existing.signature!==signature)) return conflict(res);
    if (existing.signature) return res.json(describe(row));
    try {
      await verify(signature,JSON.parse(existing.quote).message,env.SOLANA_RPC_URL);
    } catch {
      return res.status(409).json({error:'Payment is pending or the signature does not match this option.'});
    }
    const settled=await db.transaction(async tx=>{
      const locked=await tx.one('UPDATE sealed_data_options SET state=state WHERE id=? RETURNING *',[row.id]);
      const current=await tx.one('SELECT quote,signature FROM sealed_data_option_quotes WHERE option_id=? AND phase=?',[row.id,kind]);
      if (current?.signature===signature) return locked;
      if (locked?.state!==stage.pending || current?.signature || current?.quote!==existing.quote) return null;
      await tx.query('UPDATE sealed_data_option_quotes SET signature=? WHERE option_id=? AND phase=?',[signature,row.id,kind]);
      return tx.one('UPDATE sealed_data_options SET state=? WHERE id=? RETURNING *',[stage.paid,row.id]);
    });
    return settled ? res.json(describe(settled)) : conflict(res);
  });

  app.get(base+'/:id/download',authenticated,async(req,res)=>{
    const row=await get(req);
    if (!row || row.buyer!==req.wallet || row.state!=='licensed') return res.sendStatus(404);
    const {records,salt}=await storage.get(row.delivery);
    if (digestDelivery(row.id,salt,records)!==row.commitment) throw Error('Option delivery commitment mismatch.');
    res.set({'Cache-Control':'no-store','Content-Disposition':`attachment; filename="data-option-${row.id}.json"`})
      .json({records,salt,commitment:row.commitment,license});
  });
}
