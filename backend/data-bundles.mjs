import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {hash,splitPayment} from './security.mjs';
import {unpaused} from './consent-ledger.mjs';
import {buildPayment,verifyPayment,checkMainnet,rpcClient} from './settlement.mjs';

const base='/api/data-bundles';
const uuid=z.string().uuid();
const terms='Confidential Data Bundles v1. One fixed aggregate coverage report. Category counts below five are suppressed. No source rows, downloads, or further query rights. Contributors share 70% by agreed weights. Data Loom receives 30%.';
const proposal=z.strictObject({
  title:z.string().trim().min(3).max(100), field:z.string().trim().min(1).max(100),
  minRecords:z.number().int().min(5).max(30000), minCategories:z.number().int().min(1).max(6000),
  price:z.number().int().min(10000).max(1000000000),
  sources:z.array(z.strictObject({dataset:uuid,weight:z.number().int().min(1).max(100)})).min(2).max(3),
}).refine(v=>new Set(v.sources.map(s=>s.dataset)).size===v.sources.length &&
  v.sources.reduce((sum,s)=>sum+s.weight,0)===100);
const rowList=z.array(z.record(z.string(),z.json())).min(1).max(10000);

export async function installDataBundles(app,{db,storage,authenticated,env,approvedHost,attestationClient,
  build=buildPayment,verify=verifyPayment}){
  const enabled=Boolean(approvedHost&&attestationClient&&env.CONFIDENTIAL_RUNTIME==='phala');
  const payments=enabled&&env.ENABLE_QUERY_PAYMENTS==='true'&&Boolean(env.SOLANA_RPC_URL&&env.PLATFORM_WALLET);
  await db.query(`CREATE TABLE IF NOT EXISTS data_bundles(id TEXT PRIMARY KEY, creator TEXT NOT NULL,
    offer TEXT NOT NULL, created BIGINT NOT NULL, withdrawn INTEGER NOT NULL DEFAULT 0, proof TEXT)`);
  await db.query(`CREATE TABLE IF NOT EXISTS data_bundle_sources(bundle TEXT NOT NULL,dataset TEXT NOT NULL,
    owner TEXT NOT NULL,commitment TEXT NOT NULL,weight INTEGER NOT NULL,approved INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(bundle,dataset), UNIQUE(bundle,owner))`);
  await db.query(`CREATE TABLE IF NOT EXISTS data_bundle_orders(id TEXT PRIMARY KEY,bundle TEXT NOT NULL,buyer TEXT NOT NULL,
    quote TEXT NOT NULL,proof TEXT NOT NULL,signature TEXT UNIQUE,UNIQUE(bundle,buyer))`);
  const source=(db,id)=>db.one(`SELECT d.id,d.owner,d.commitment FROM datasets d
    WHERE d.id=? AND d.state='draft' AND ${unpaused}`,[id]);
  const bundle=id=>db.one('SELECT * FROM data_bundles WHERE id=?',[uuid.parse(id)]);
  const sources=(db,id)=>db.query('SELECT * FROM data_bundle_sources WHERE bundle=? ORDER BY dataset',[id]).then(r=>r.rows);
  async function active(db,id){
    const registered=await sources(db,id);
    if(registered.length<2||registered.some(s=>!s.approved))return null;
    for(const s of registered){
      const current=await source(db,s.dataset);
      if(current?.commitment!==s.commitment||current.owner!==s.owner)return null;
    }
    return registered;
  }
  const unavailable=res=>res.status(409).json({error:'Bundle unavailable for this action'});
  const noStore=(_req,res,next)=>{res.set('Cache-Control','no-store');next();};
  app.use(base,noStore);
  app.get(base+'/status',(_req,res)=>res.json({enabled,payments,terms}));
  app.get(base,authenticated,async(req,res)=>{
    const {rows}=await db.query(`SELECT id,creator,offer,withdrawn,proof FROM data_bundles b WHERE
      (withdrawn=0 AND proof IS NOT NULL) OR creator=? OR EXISTS
      (SELECT 1 FROM data_bundle_sources s WHERE s.bundle=b.id AND s.owner=?)
      OR EXISTS (SELECT 1 FROM data_bundle_orders o WHERE o.bundle=b.id AND o.buyer=?)
      ORDER BY created DESC LIMIT 100`,[req.wallet,req.wallet,req.wallet]);
    const offers=[];
    for(const row of rows){
      const contributors=await sources(db,row.id);
      const participant=row.creator===req.wallet||contributors.some(s=>s.owner===req.wallet);
      const ready=!row.withdrawn&&Boolean(row.proof)&&Boolean(await active(db,row.id));
      const order=await db.one('SELECT id,signature FROM data_bundle_orders WHERE bundle=? AND buyer=?',[row.id,req.wallet]);
      if(!participant&&!ready&&!order)continue;
      offers.push({id:row.id,offer:JSON.parse(row.offer),ready,withdrawn:!!row.withdrawn,
        creator:row.creator===req.wallet,contributor:contributors.some(s=>s.owner===req.wallet),
        ownApproval:contributors.find(s=>s.owner===req.wallet)?.approved===1,
        ...(participant?{sources:contributors.map(s=>({dataset:s.dataset,weight:s.weight,approved:!!s.approved}))}:{}),
        order});
    }
    res.json(offers);
  });
  app.post(base,authenticated,async(req,res)=>{
    if(!enabled)return unavailable(res);
    const {sources:requested,...offer}=proposal.parse(req.body);
    const id=randomUUID();
    const created=await db.transaction(async tx=>{
      const versions=[];
      for(const s of requested){
        const dataset=await source(tx,s.dataset);
        if(!dataset)return false;
        versions.push({...dataset,weight:s.weight});
      }
      if(!versions.some(v=>v.owner===req.wallet)||new Set(versions.map(v=>v.owner)).size!==versions.length)return false;
      await tx.query('INSERT INTO data_bundles(id,creator,offer,created) VALUES(?,?,?,?)',[id,req.wallet,JSON.stringify(offer),Date.now()]);
      for(const v of versions)await tx.query('INSERT INTO data_bundle_sources(bundle,dataset,owner,commitment,weight) VALUES(?,?,?,?,?)',
        [id,v.id,v.owner,v.commitment,v.weight]);
      return true;
    });
    return created?res.status(201).json({id}):unavailable(res);
  });
  app.post(base+'/:id/approve',authenticated,async(req,res)=>{
    z.strictObject({consent:z.literal(true)}).parse(req.body);
    const row=await bundle(req.params.id);
    if(!enabled||!row||row.withdrawn||row.proof)return unavailable(res);
    const updated=await db.one(`UPDATE data_bundle_sources SET approved=1 WHERE bundle=? AND owner=?
      AND NOT EXISTS (SELECT 1 FROM data_bundles WHERE id=? AND (withdrawn=1 OR proof IS NOT NULL))
      AND EXISTS (SELECT 1 FROM datasets d WHERE d.id=data_bundle_sources.dataset AND d.owner=data_bundle_sources.owner
        AND d.commitment=data_bundle_sources.commitment AND d.state='draft' AND ${unpaused}) RETURNING dataset`,
      [row.id,req.wallet,row.id]);
    return updated?res.json({approved:true}):unavailable(res);
  });
  app.post(base+'/:id/withdraw',authenticated,async(req,res)=>{
    const row=await bundle(req.params.id);
    if(!row)return res.sendStatus(404);
    const withdrawn=await db.one(`UPDATE data_bundles SET withdrawn=1 WHERE id=? AND
      (creator=? OR EXISTS(SELECT 1 FROM data_bundle_sources WHERE bundle=? AND owner=?)) RETURNING id`,
      [row.id,req.wallet,row.id,req.wallet]);
    return withdrawn?res.json({withdrawn:true}):res.sendStatus(404);
  });
  app.post(base+'/:id/evaluate',authenticated,async(req,res)=>{
    const row=await bundle(req.params.id);
    if(!enabled||!row||row.creator!==req.wallet||row.withdrawn||row.proof)return unavailable(res);
    const included=await active(db,row.id);
    if(!included)return unavailable(res);
    const offer=JSON.parse(row.offer);
    const counts=new Map();
    let records=0;
    for(const s of included){
      const object=await storage.get(s.dataset);
      if(!object?.salt||hash(object.salt+'\n'+object.content)!==s.commitment)return unavailable(res);
      let rows;
      try{rows=rowList.parse(JSON.parse(object.content));}
      catch{return res.status(422).json({error:'Each source must be a JSON array of up to 10,000 objects'});}
      for(const item of rows){
        const value=Object.hasOwn(item,offer.field)&&item[offer.field];
        if(typeof value!=='string'||!value.trim())continue;
        const category=value.normalize('NFC').trim().toLowerCase();
        counts.set(category,(counts.get(category)||0)+1);
        records++;
      }
    }
    const groups=[...counts.values()].filter(count=>count>=5).sort((a,b)=>b-a);
    if(records<offer.minRecords||groups.length<offer.minCategories)
      return res.status(422).json({error:'The bundle did not meet both coverage thresholds'});
    const report={format:'dataloom-data-bundle-v1',bundle:row.id,offer,
      commitments:included.map(s=>s.commitment),covered:true,evaluatedAt:new Date().toISOString()};
    const details={publishedGroups:groups.length,groupSizes:groups.slice(0,25)};
    const detailsHash=hash(JSON.stringify(details));
    report.detailsHash=detailsHash;
    const reportData=hash(JSON.stringify(report));
    const quote=await attestationClient.getQuote(Buffer.from(reportData,'hex'));
    if(!quote?.quote)return res.status(503).json({error:'Coverage attestation unavailable'});
    const proof={report,attestation:{reportData,quote},details};
    const published=await db.transaction(async tx=>{
      if(!await active(tx,row.id))return null;
      return tx.one('UPDATE data_bundles SET proof=? WHERE id=? AND withdrawn=0 AND proof IS NULL RETURNING id',[JSON.stringify(proof),row.id]);
    });
    return published?res.json({id:row.id}):unavailable(res);
  });
  app.get(base+'/:id/coverage',authenticated,async(req,res)=>{
    const row=await bundle(req.params.id);
    if(!enabled||!row?.proof||row.withdrawn||!await active(db,row.id))return res.sendStatus(404);
    const {report,attestation}=JSON.parse(row.proof);
    res.json({report,attestation});
  });
  app.post(base+'/:id/checkout',authenticated,async(req,res)=>{
    const {version}=z.strictObject({version:z.union([z.literal(0),z.literal(1)]),accept:z.literal(true)}).parse(req.body);
    const row=await bundle(req.params.id);
    if(!payments||!row?.proof||row.withdrawn)return unavailable(res);
    const prior=await db.one('SELECT id,quote,signature FROM data_bundle_orders WHERE bundle=? AND buyer=?',[row.id,req.wallet]);
    if(prior?.signature)return res.json({id:prior.id,paid:true});
    if(prior){
      const old=JSON.parse(prior.quote),rpc=rpcClient(env.SOLANA_RPC_URL);
      await checkMainnet(rpc);
      const height=await rpc('getBlockHeight',[{commitment:'finalized'}]);
      if(!Number.isSafeInteger(height)||!Number.isSafeInteger(old.lastValidBlockHeight))return unavailable(res);
      if(height<=old.lastValidBlockHeight)
        return old.version===version?res.json({id:prior.id,...old}):unavailable(res);
      const earliest=await rpc('getFirstAvailableBlock');
      if(!Number.isSafeInteger(earliest)||!Number.isSafeInteger(old.quoteSlot)||earliest>old.quoteSlot)
        return res.status(409).json({error:'Payment history is unavailable. Verify your submitted signature.'});
      let complete=false,before;
      for(let page=0;page<10&&!complete;page++){
        const history=await rpc('getSignaturesForAddress',[req.wallet,{commitment:'finalized',limit:100,before}]);
        for(const tx of history){
          if(tx.slot<old.quoteSlot){complete=true;break;}
          if(!tx.err&&tx.memo?.includes('DataLoom:v1:'+prior.id+':')){
            try{await verify(tx.signature,old.message,env.SOLANA_RPC_URL);}
            catch{return unavailable(res);}
            const paid=await db.one('UPDATE data_bundle_orders SET signature=? WHERE id=? AND signature IS NULL AND quote=? RETURNING id',
              [tx.signature,prior.id,prior.quote]);
            return paid?res.json({id:prior.id,paid:true}):unavailable(res);
          }
        }
        if(history.length<100)complete=true;
        else before=history.at(-1).signature;
      }
      if(!complete)return res.status(409).json({error:'Verify your previous signature before preparing another payment'});
    }
    const included=await active(db,row.id);
    if(!included||included.some(s=>s.owner===req.wallet))return unavailable(res);
    const {price}=JSON.parse(row.offer);
    const {seller}=splitPayment(price);
    let cumulative=0n;
    const trialContributors=included.map(s=>{
      const previous=cumulative;
      cumulative+=BigInt(s.weight);
      return {owner:s.owner,amount:String(seller*cumulative/100n-seller*previous/100n)};
    });
    const id=prior?.id??randomUUID();
    const quote={...await build({id,buyer:req.wallet,seller:included[0].owner,platform:env.PLATFORM_WALLET,price,
      commitment:JSON.parse(row.proof).attestation.reportData,license:terms,version,rpcUrl:env.SOLANA_RPC_URL,trialContributors}),version};
    const saved=await db.transaction(async tx=>{
      const current=await tx.one('UPDATE data_bundles SET withdrawn=withdrawn WHERE id=? AND withdrawn=0 AND proof=? RETURNING id',[row.id,row.proof]);
      if(!current||!await active(tx,row.id))return null;
      if(prior)return tx.one('UPDATE data_bundle_orders SET quote=? WHERE id=? AND signature IS NULL AND quote=? RETURNING id',
        [JSON.stringify(quote),id,prior.quote]);
      return tx.one(`INSERT INTO data_bundle_orders(id,bundle,buyer,quote,proof) VALUES(?,?,?,?,?)
        ON CONFLICT(bundle,buyer) DO NOTHING RETURNING id`,[id,row.id,req.wallet,JSON.stringify(quote),row.proof]);
    });
    return saved?res.json({id,...quote}):unavailable(res);
  });
  const order=req=>db.one('SELECT * FROM data_bundle_orders WHERE id=? AND buyer=?',[uuid.parse(req.params.order),req.wallet]);
  app.post(base+'/orders/:order/confirm',authenticated,async(req,res)=>{
    const {signature}=z.strictObject({signature:z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{80,90}$/)}).parse(req.body);
    const current=await order(req);
    if(!current||(current.signature&&current.signature!==signature))return unavailable(res);
    if(!current.signature){
      try{await verify(signature,JSON.parse(current.quote).message,env.SOLANA_RPC_URL);}
      catch{return res.status(409).json({error:'Payment is pending or does not match this bundle'});}
      const updated=await db.one('UPDATE data_bundle_orders SET signature=? WHERE id=? AND signature IS NULL AND quote=? RETURNING id',[signature,current.id,current.quote]);
      if(!updated&&(await order(req))?.signature!==signature)return unavailable(res);
    }
    res.json({paid:true});
  });
  app.get(base+'/orders/:order',authenticated,async(req,res)=>{
    const current=await order(req);
    if(!enabled||!current?.signature)return res.sendStatus(404);
    res.json(JSON.parse(current.proof));
  });
}
