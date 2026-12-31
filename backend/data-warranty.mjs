import {z} from 'zod';
import {hash} from './security.mjs';
import {canReplaceQuote,rpcClient} from './settlement.mjs';

const base='/api/data-warranty';
const uuid=z.string().uuid();
const policy=z.strictObject({
  dataset:uuid,field:z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/),
  allowed:z.array(z.string().trim().min(1).max(80)).min(1).max(50),
  minimumBps:z.number().int().min(1).max(10000),
  credit:z.number().int().min(10000).max(1_000_000_000),
  claimDays:z.number().int().min(1).max(90),consent:z.literal(true)
}).refine(value=>new Set(value.allowed).size===value.allowed.length);
const disabled={offer:async()=>null,eligible:async()=>null,bind:async()=>{},reserve:async()=>false};

export function passesWarranty(content,{field,allowed,minimumBps}){
  const rows=z.array(z.record(z.string(),z.unknown())).min(1).max(10000).parse(JSON.parse(content));
  const labels=new Set(allowed);
  const valid=rows.filter(row=>Object.hasOwn(row,field)&&labels.has(row[field])).length;
  return valid*10000>=rows.length*minimumBps;
}

export async function installDataWarranty(app,{db,storage,env,authenticated,approvedHost,protectedRuntime,attestationClient,checkExpired=canReplaceQuote}){
  const enabled=Boolean(env.ENABLE_DATA_WARRANTY==='true'&&approvedHost&&protectedRuntime&&attestationClient);
  app.get(base+'/status',(_req,res)=>res.json({enabled,check:'allowed-label-coverage-v1'}));
  if(!enabled)return disabled;

  await db.query(`CREATE TABLE IF NOT EXISTS data_warranty_offers (
    dataset TEXT PRIMARY KEY, seller TEXT NOT NULL, commitment TEXT NOT NULL, policy TEXT NOT NULL)`);
  await db.query(`CREATE TABLE IF NOT EXISTS data_warranty_orders (
    order_id TEXT PRIMARY KEY, commitment TEXT NOT NULL, policy TEXT NOT NULL)`);
  await db.query(`CREATE TABLE IF NOT EXISTS data_warranty_claims (
    order_id TEXT PRIMARY KEY, buyer TEXT NOT NULL, seller TEXT NOT NULL, passed INTEGER NOT NULL,
    amount BIGINT NOT NULL, redeemed_order TEXT UNIQUE, quote_slot BIGINT, last_valid_block_height BIGINT)`);
  const offer=async(client,dataset)=>{
    const row=await client.one('SELECT policy FROM data_warranty_offers WHERE dataset=? AND seller=? AND commitment=?',
      [dataset.id,dataset.owner,dataset.commitment]);
    return row?JSON.parse(row.policy):null;
  };
  async function eligible(client,dataset,buyer){
    const row=await client.one(`SELECT order_id,amount FROM data_warranty_claims
      WHERE buyer=? AND seller=? AND redeemed_order IS NULL AND amount<=? AND amount>0
      ORDER BY amount DESC,order_id LIMIT 1`,[buyer,dataset.owner,Number(dataset.price)-10000]);
    return row?{claim:row.order_id,amount:Number(row.amount)}:null;
  }
  async function reserve(client,dataset,buyer,order,credit,quote){
    if(!Number.isSafeInteger(quote.quoteSlot)||!Number.isSafeInteger(quote.lastValidBlockHeight))return false;
    return Boolean(await client.one(`UPDATE data_warranty_claims SET redeemed_order=?,quote_slot=?,last_valid_block_height=? WHERE order_id=? AND buyer=?
      AND seller=? AND amount=? AND redeemed_order IS NULL RETURNING order_id`,
      [order,quote.quoteSlot,quote.lastValidBlockHeight,credit.claim,buyer,dataset.owner,credit.amount]));
  }
  const bind=(client,id,dataset,terms)=>client.query('INSERT INTO data_warranty_orders VALUES(?,?,?)',
    [id,dataset.commitment,JSON.stringify(terms)]);

  app.post(base+'/offers',authenticated,async(req,res)=>{
    const {dataset,consent,...terms}=policy.parse(req.body);
    const saved=await db.transaction(async tx=>{
      const version=await tx.one(`UPDATE datasets SET state=state WHERE id=? AND owner=? AND state IN ('draft','published')
        RETURNING commitment`,[dataset,req.wallet]);
      if(!version)return false;
      const item=await storage.get(dataset);
      if(item?.owner!==req.wallet || typeof item.content!=='string' || !item.salt ||
         hash(item.salt+'\n'+item.content)!==version.commitment)return false;
      try{passesWarranty(item.content,terms);}catch{return false;}
      await tx.query(`INSERT INTO data_warranty_offers VALUES(?,?,?,?)
        ON CONFLICT(dataset) DO UPDATE SET seller=excluded.seller,commitment=excluded.commitment,policy=excluded.policy`,
        [dataset,req.wallet,version.commitment,JSON.stringify(terms)]);
      return true;
    });
    if(!saved)return res.status(422).json({error:'Choose an owned JSON dataset version with 1–10,000 object rows.'});
    res.json({dataset,...terms});
  });
  app.get(base,authenticated,async(req,res)=>{
    const {rows}=await db.query(`SELECT o.id,w.policy,c.passed,c.amount,c.redeemed_order FROM data_warranty_orders w
      JOIN orders o ON o.id=w.order_id LEFT JOIN data_warranty_claims c ON c.order_id=o.id
      WHERE o.buyer=? AND o.state='paid' ORDER BY o.created DESC LIMIT 50`,[req.wallet]);
    res.set('Cache-Control','no-store').json({orders:rows.map(row=>({...row,policy:JSON.parse(row.policy)}))});
  });
  app.post(base+'/:id/recover-credit',authenticated,async(req,res)=>{
    const id=uuid.parse(req.params.id);
    const pending=await db.one(`SELECT c.redeemed_order,c.quote_slot,c.last_valid_block_height FROM data_warranty_claims c
      WHERE c.order_id=? AND c.buyer=? AND c.amount>0`,[id,req.wallet]);
    if(!pending)return res.sendStatus(404);
    if(!pending.redeemed_order)return res.json({available:true});
    const reference=pending.redeemed_order;
    const order=await db.one("SELECT id FROM orders WHERE id=? AND buyer=? AND state='prepared' AND signature IS NULL",
      [reference,req.wallet]);
    if(!order||pending.quote_slot==null||pending.last_valid_block_height==null)
      return res.status(409).json({error:'Only an abandoned prepared checkout can release a credit.'});
    let expired;
    try{
      expired=await checkExpired(rpcClient(env.SOLANA_RPC_URL),{reference,quoteSlot:Number(pending.quote_slot),
        lastValidBlockHeight:Number(pending.last_valid_block_height)},req.wallet);
    }catch{return res.status(503).json({error:'Solana checkout history is unavailable. Retry later.'});}
    if(!expired)return res.status(409).json({error:'Checkout may still settle or needs payment recovery. Check Purchases & recovery.'});
    const released=await db.transaction(async tx=>{
      const abandoned=await tx.one(`UPDATE orders SET state='abandoned' WHERE id=? AND buyer=? AND state='prepared'
        AND signature IS NULL RETURNING id`,[reference,req.wallet]);
      if(!abandoned)return false;
      const claim=await tx.one(`UPDATE data_warranty_claims SET redeemed_order=NULL,quote_slot=NULL,last_valid_block_height=NULL
        WHERE order_id=? AND buyer=? AND redeemed_order=? RETURNING order_id`,[id,req.wallet,reference]);
      if(!claim)throw Error('Warranty credit reservation changed');
      return true;
    });
    return released?res.json({available:true}):res.sendStatus(409);
  });
  app.post(base+'/:id/claim',authenticated,async(req,res)=>{
    const id=uuid.parse(req.params.id);
    const order=await db.one(`SELECT o.*,w.commitment,w.policy,l.created AS licensed FROM orders o
      JOIN data_warranty_orders w ON w.order_id=o.id JOIN licenses l ON l.order_id=o.id AND l.buyer=o.buyer
      WHERE o.id=? AND o.buyer=? AND o.state='paid' AND o.signature IS NOT NULL`,[id,req.wallet]);
    if(!order)return res.sendStatus(404);
    const existing=()=>db.one('SELECT passed,amount FROM data_warranty_claims WHERE order_id=?',[id]);
    const reply=row=>res.set('Cache-Control','no-store').json({passed:Boolean(row.passed),credit:Number(row.amount)});
    const prior=await existing();
    if(prior)return reply(prior);
    const terms=JSON.parse(order.policy);
    const deadline=Number(order.licensed)+terms.claimDays*86400000;
    if(deadline<=Date.now())return res.status(409).json({error:'Warranty claim window ended.'});
    let passed;
    try{
      const item=await storage.get(order.dataset);
      if(item?.owner!==order.seller||typeof item.content!=='string'||!item.salt||
         hash(item.salt+'\n'+item.content)!==order.commitment)throw Error('Source mismatch');
      passed=passesWarranty(item.content,terms);
    }catch{return res.status(409).json({error:'The purchased version could not be verified.'});}
    const recorded=await db.one(`INSERT INTO data_warranty_claims(order_id,buyer,seller,passed,amount)
      SELECT ?,?,?,?,? WHERE ?>? ON CONFLICT DO NOTHING RETURNING passed,amount`,
      [id,req.wallet,order.seller,passed?1:0,passed?0:Math.min(terms.credit,Number(order.price)),deadline,Date.now()]);
    const result=recorded||await existing();
    return result?reply(result):res.sendStatus(409);
  });
  return {offer,eligible,bind,reserve};
}
