import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {hash} from './security.mjs';
import {unpaused} from './consent-ledger.mjs';
import {buildPayment,verifyPayment} from './settlement.mjs';

const uuid=z.string().uuid();
const scalar=z.union([z.string().max(1000),z.number(),z.boolean()]);
const terms='Private Data Correction Bounty v1. Buyer-approved USDC payment for an attested correction. The contributor receives 70%, Data Loom receives 30%.';
const base='/api/data-subscriptions/:id/correction-bounties';

export async function installCorrectionBounties(app,{db,authenticated,noStore,find,licensedRoot,snapshot,attestationClient,
  env,payments,build=buildPayment,verify=verifyPayment}){
  await db.query(`CREATE TABLE IF NOT EXISTS correction_bounties (
    id TEXT PRIMARY KEY, subscription TEXT NOT NULL, original TEXT NOT NULL, issue TEXT NOT NULL,
    price BIGINT NOT NULL, receipt TEXT, quote TEXT, signature TEXT UNIQUE
  )`);
  async function grant(req){
    const s=await find(db,uuid.parse(req.params.id));
    return s&&[s.owner,s.buyer].includes(req.wallet)?s:null;
  }
  const active=async s=>{
    const current=await find(db,s.id);
    return current?.state==='active'&&Number(current.expires)>Date.now()&&Boolean(await licensedRoot(db,current));
  };
  const get=(s,req)=>db.one('SELECT * FROM correction_bounties WHERE subscription=? AND id=?',[s.id,uuid.parse(req.params.bounty)]);
  const unavailable=res=>res.status(409).json({error:'Bounty or snapshot unavailable for this action.'});

  app.get(base,authenticated,noStore,async(req,res)=>{
    const s=await grant(req);
    if(!s)return res.sendStatus(404);
    const {rows}=await db.query('SELECT id,original,issue,price,receipt,signature FROM correction_bounties WHERE subscription=? ORDER BY id LIMIT 100',[s.id]);
    res.json(rows.map(r=>({...r,issue:JSON.parse(r.issue),receipt:r.receipt?JSON.parse(r.receipt):null})));
  });
  app.post(base,authenticated,noStore,async(req,res)=>{
    const {original,price,...issue}=z.strictObject({original:uuid,price:z.number().int().min(10000).max(1000000000),
      keyField:z.string().trim().min(1).max(100),key:scalar,field:z.string().trim().min(1).max(100),expected:scalar}).parse(req.body);
    const s=await grant(req);
    if(!payments||s?.buyer!==req.wallet||!await active(s)||issue.field===issue.keyField)return unavailable(res);
    const old=await snapshot(s,original);
    const affected=old?.rows.filter(row=>Object.hasOwn(row,issue.keyField)&&row[issue.keyField]===issue.key);
    if(affected?.length!==1||!Object.hasOwn(affected[0],issue.field)||affected[0][issue.field]===issue.expected)return unavailable(res);
    const id=randomUUID();
    await db.query('INSERT INTO correction_bounties(id,subscription,original,issue,price) VALUES(?,?,?,?,?)',
      [id,s.id,original,JSON.stringify(issue),price]);
    res.status(201).json({id});
  });
  app.post(base+'/:bounty/verify',authenticated,noStore,async(req,res)=>{
    const {corrected}=z.strictObject({corrected:uuid}).parse(req.body);
    const s=await grant(req);
    if(s?.owner!==req.wallet||!await active(s))return unavailable(res);
    const b=await get(s,req);
    if(!b||b.receipt||corrected===b.original)return unavailable(res);
    const [before,after]=await Promise.all([snapshot(s,b.original),snapshot(s,corrected)]);
    if(!before||!after||after.checkedAt<=before.checkedAt)return unavailable(res);
    const issue=JSON.parse(b.issue);
    const matches=after.rows.filter(row=>Object.hasOwn(row,issue.keyField)&&row[issue.keyField]===issue.key);
    if(matches.length!==1||!Object.hasOwn(matches[0],issue.field)||matches[0][issue.field]!==issue.expected)
      return res.status(422).json({error:'The corrected snapshot does not satisfy the agreed check.'});
    const report={format:'dataloom-correction-bounty-v1',bounty:b.id,subscription:s.id,original:b.original,
      originalDigest:before.digest,corrected,correctedDigest:after.digest,criteriaDigest:hash(b.issue),passed:true};
    const reportData=hash(JSON.stringify(report));
    const quote=await attestationClient.getQuote(Buffer.from(reportData,'hex'));
    if(!quote?.quote)return res.sendStatus(503);
    if(!await active(s)||!await snapshot(s,b.original)||!await snapshot(s,corrected))return unavailable(res);
    const receipt={report,attestation:{reportData,quote}};
    const saved=await db.one('UPDATE correction_bounties SET receipt=? WHERE id=? AND receipt IS NULL RETURNING id',
      [JSON.stringify(receipt),b.id]);
    return saved?res.json(receipt):unavailable(res);
  });
  app.post(base+'/:bounty/checkout',authenticated,noStore,async(req,res)=>{
    const {version}=z.strictObject({version:z.union([z.literal(0),z.literal(1)]),accept:z.literal(true)}).parse(req.body);
    const s=await grant(req);
    if(!payments||s?.buyer!==req.wallet)return unavailable(res);
    const b=await get(s,req);
    if(!b?.receipt||b.signature)return unavailable(res);
    if(b.quote){
      const quote=JSON.parse(b.quote);
      return quote.version===version?res.json(quote):unavailable(res);
    }
    const quote={...await build({buyer:s.buyer,seller:s.owner,platform:env.PLATFORM_WALLET,price:b.price,id:b.id,
      commitment:JSON.parse(b.receipt).attestation.reportData,license:terms,version,rpcUrl:env.SOLANA_RPC_URL}),version};
    const saved=await db.one('UPDATE correction_bounties SET quote=? WHERE id=? AND quote IS NULL RETURNING id',
      [JSON.stringify(quote),b.id]);
    return saved?res.json(quote):unavailable(res);
  });
  app.post(base+'/:bounty/confirm',authenticated,noStore,async(req,res)=>{
    const {signature}=z.strictObject({signature:z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{80,90}$/)}).parse(req.body);
    const s=await grant(req);
    if(s?.buyer!==req.wallet)return unavailable(res);
    const b=await get(s,req);
    if(!b?.quote||(b.signature&&b.signature!==signature))return unavailable(res);
    if(!b.signature){
      try{await verify(signature,JSON.parse(b.quote).message,env.SOLANA_RPC_URL);}
      catch{return unavailable(res);}
      const saved=await db.one('UPDATE correction_bounties SET signature=? WHERE id=? AND signature IS NULL RETURNING signature',[signature,b.id]);
      if((saved??await get(s,req)).signature!==signature)return unavailable(res);
    }
    res.json({signature});
  });
}
