import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {hash,splitPayment,validWallet} from './security.mjs';
import {unpaused} from './consent-ledger.mjs';
import {buildPayment,verifyPayment,checkMainnet,rpcClient} from './settlement.mjs';

const base = '/api/license-exchange';
const uuid = z.string().uuid();
const propose = z.strictObject({
  license:uuid, buyer:z.string().refine(validWallet), price:z.number().int().min(10000).max(1000000000),
  contributorShare:z.number().int().min(0).max(100),
});
const rider = 'Data Loom License Exchange v1. The contributor authorizes transfer of this access grant to the named buyer on the agreed terms. No transfer of raw copies or ownership. Platform access moves after finalized settlement. Previously downloaded copies cannot be remotely revoked.';

export async function installLicenseExchange(app,{db,authenticated,env,payments,build=buildPayment,verify=verifyPayment}){
  await db.query(`CREATE TABLE IF NOT EXISTS license_transfers (
    id TEXT PRIMARY KEY, license TEXT NOT NULL, dataset TEXT NOT NULL, commitment TEXT NOT NULL,
    seller TEXT NOT NULL, buyer TEXT NOT NULL, contributor TEXT NOT NULL, price BIGINT NOT NULL,
    share INTEGER NOT NULL, terms TEXT NOT NULL, state TEXT NOT NULL, created BIGINT NOT NULL,
    quote TEXT, signature TEXT UNIQUE
  )`);
  await db.query("CREATE UNIQUE INDEX IF NOT EXISTS license_transfer_active ON license_transfers(license) WHERE state IN ('proposed','approved','prepared')");
  const transferTerms=terms=>terms.endsWith(rider)?terms:terms+'\n'+rider;
  const unavailable=res=>res.status(409).json({error:'Transfer unavailable for this action'});
  const get=(id,wallet)=>db.one('SELECT * FROM license_transfers WHERE id=? AND (seller=? OR buyer=? OR contributor=?)',
    [uuid.parse(id),wallet,wallet,wallet]);
  const supply=(tx,id,seller)=>tx.one(`SELECT l.id,l.dataset,l.terms,d.owner,d.commitment,d.title
    FROM licenses l JOIN datasets d ON d.id=l.dataset JOIN orders o ON o.id=l.order_id
    WHERE l.id=? AND l.buyer=? AND o.state='paid' AND d.state='published' AND ${unpaused}
      AND NOT EXISTS (SELECT 1 FROM exclusive_offers e WHERE e.order_id=l.order_id)
      AND NOT EXISTS (SELECT 1 FROM sealed_auctions a WHERE a.dataset=d.id)
      AND NOT EXISTS (SELECT 1 FROM order_royalties r WHERE r.order_id=l.order_id)`,[id,seller]);
  const available=async(tx,row)=>{
    const license=await supply(tx,row.license,row.seller);
    return license?.commitment===row.commitment&&license.owner===row.contributor&&
      !await tx.one('SELECT id FROM licenses WHERE dataset=? AND buyer=?',[row.dataset,row.buyer]);
  };

  app.use(base,(_req,res,next)=>{res.set('Cache-Control','no-store');next();});
  app.get(base+'/status',(_req,res)=>res.json({enabled:payments}));
  app.get(base,authenticated,async(req,res)=>{
    const {rows}=await db.query(`SELECT t.*,d.title FROM license_transfers t JOIN datasets d ON d.id=t.dataset
      WHERE t.seller=? OR t.buyer=? OR t.contributor=? ORDER BY t.created DESC LIMIT 100`,[req.wallet,req.wallet,req.wallet]);
    res.json(rows.map(({quote,...row})=>({...row,hasCheckout:!!quote})));
  });
  app.post(base,authenticated,async(req,res)=>{
    if(!payments)return unavailable(res);
    const input=propose.parse(req.body);
    const license=await supply(db,input.license,req.wallet);
    if(!license||input.buyer===req.wallet||input.buyer===license.owner)return unavailable(res);
    const id=randomUUID();
    const row=await db.one(`INSERT INTO license_transfers(id,license,dataset,commitment,seller,buyer,contributor,price,share,terms,state,created)
      VALUES(?,?,?,?,?,?,?,?,?,?,'proposed',?) ON CONFLICT DO NOTHING RETURNING id`,
    [id,input.license,license.dataset,license.commitment,req.wallet,input.buyer,license.owner,input.price,input.contributorShare,license.terms,Date.now()]);
    return row?res.status(201).json({id}):unavailable(res);
  });
  app.post(base+'/:id/approve',authenticated,async(req,res)=>{
    z.strictObject({consent:z.literal(true)}).parse(req.body);
    const row=await get(req.params.id,req.wallet);
    if(!payments||row?.contributor!==req.wallet||!await available(db,row))return unavailable(res);
    const approved=await db.one("UPDATE license_transfers SET state='approved' WHERE id=? AND state='proposed' RETURNING id",[row.id]);
    return approved?res.json({approved:true}):unavailable(res);
  });
  app.post(base+'/:id/cancel',authenticated,async(req,res)=>{
    const row=await get(req.params.id,req.wallet);
    if(!row)return unavailable(res);
    const cancelled=await db.one("UPDATE license_transfers SET state='cancelled' WHERE id=? AND state IN ('proposed','approved') RETURNING id",[row.id]);
    return cancelled?res.json({cancelled:true}):unavailable(res);
  });
  app.post(base+'/:id/checkout',authenticated,async(req,res)=>{
    const {version}=z.strictObject({version:z.union([z.literal(0),z.literal(1)]),accept:z.literal(true)}).parse(req.body);
    const row=await get(req.params.id,req.wallet);
    if(!payments||row?.buyer!==req.wallet)return unavailable(res);
    if(row.state==='prepared'){
      const quote=JSON.parse(row.quote);
      const rpc=rpcClient(env.SOLANA_RPC_URL);
      await checkMainnet(rpc);
      const height=await rpc('getBlockHeight',[{commitment:'finalized'}]);
      if(!Number.isSafeInteger(height)||!Number.isSafeInteger(quote.lastValidBlockHeight))return unavailable(res);
      if(height<=quote.lastValidBlockHeight)return quote.version===version?res.json(quote):unavailable(res);
      const earliest=await rpc('getFirstAvailableBlock');
      if(!Number.isSafeInteger(earliest)||!Number.isSafeInteger(quote.quoteSlot)||earliest>quote.quoteSlot)
        return res.status(409).json({error:'Payment history is unavailable. Verify your original signature.'});
      let before,complete=false;
      for(let page=0;page<10&&!complete;page++){
        const history=await rpc('getSignaturesForAddress',[row.buyer,{commitment:'finalized',limit:100,before}]);
        for(const transaction of history){
          if(transaction.slot<quote.quoteSlot){complete=true;break;}
          if(!transaction.err&&transaction.memo?.includes('DataLoom:v1:'+row.id+':'))
            return res.status(409).json({error:'Verify the existing payment signature before retrying',signature:transaction.signature});
        }
        if(history.length<100)complete=true;
        else before=history.at(-1).signature;
      }
      if(!complete)return unavailable(res);
    }else if(row.state!=='approved')return unavailable(res);
    if(!await available(db,row))return unavailable(res);
    const {seller}=splitPayment(row.price);
    const contributorAmount=seller*BigInt(row.share)/100n;
    const commitment=hash(JSON.stringify([row.commitment,row.license,row.seller,row.buyer,row.contributor,row.share,String(row.price)]));
    const quote={...await build({id:row.id,buyer:row.buyer,seller:row.seller,platform:env.PLATFORM_WALLET,
      price:row.price,commitment,license:transferTerms(row.terms),version,rpcUrl:env.SOLANA_RPC_URL,
      royalties:contributorAmount?[{recipient:row.contributor,amount:String(contributorAmount)}]:[]}),version};
    const issued=await db.transaction(async tx=>{
      const locked=await tx.one("UPDATE license_transfers SET state=state WHERE id=? AND state=? AND quote IS NOT DISTINCT FROM ? RETURNING id",[row.id,row.state,row.quote]);
      if(!locked||!await available(tx,row))return null;
      return tx.one("UPDATE license_transfers SET state='prepared',quote=? WHERE id=? RETURNING id",[JSON.stringify(quote),row.id]);
    });
    return issued?res.json(quote):unavailable(res);
  });
  app.post(base+'/:id/confirm',authenticated,async(req,res)=>{
    const {signature}=z.strictObject({signature:z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{80,90}$/)}).parse(req.body);
    const row=await get(req.params.id,req.wallet);
    if(row?.buyer!==req.wallet||!['prepared','settled'].includes(row.state))return unavailable(res);
    if(row.signature===signature)return res.json({settled:true});
    if(row.signature)return unavailable(res);
    try{await verify(signature,JSON.parse(row.quote).message,env.SOLANA_RPC_URL);}
    catch{return res.status(409).json({error:'Payment is pending or does not match the transfer'});}
    const settled=await db.transaction(async tx=>{
      const locked=await tx.one("UPDATE license_transfers SET state=state WHERE id=? AND state='prepared' AND quote=? RETURNING id",[row.id,row.quote]);
      if(!locked)return (await tx.one('SELECT signature FROM license_transfers WHERE id=?',[row.id]))?.signature===signature;
      const moved=await tx.one('UPDATE licenses SET buyer=?,terms=? WHERE id=? AND buyer=? AND dataset=? RETURNING id',
        [row.buyer,transferTerms(row.terms),row.license,row.seller,row.dataset]);
      if(!moved)throw Error('License holder changed before settlement');
      await tx.query("UPDATE license_transfers SET state='settled',signature=? WHERE id=?",[signature,row.id]);
      return true;
    });
    return settled?res.json({settled:true}):unavailable(res);
  });
}
