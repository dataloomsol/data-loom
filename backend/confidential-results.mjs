import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {hash,validWallet} from './security.mjs';
import {unpaused} from './consent-ledger.mjs';

const base='/api/confidential-results';
const hour=3600000;
const minRows=20;
const maxRows=10000;
const id=z.string().uuid();
const fields=z.array(z.enum(['stockoutRisk','inventoryHealth'])).min(1).max(2)
  .refine(values=>new Set(values).size===values.length);
const create=z.object({
  title:z.string().trim().min(1).max(80),
  suppliers:z.array(z.string().refine(validWallet)).min(2).max(5)
    .refine(values=>new Set(values).size===values.length),
  cadence:z.enum(['daily','weekly']),
  expires:z.number().int(),
  consent:z.literal(true)
}).strict();
const grant=z.object({version:id,fields,consent:z.literal(true)}).strict();

export function inventoryBands(contents,allowed) {
  let total=0, atRisk=0, out=0;
  for(const content of contents){
    const rows=JSON.parse(content);
    if(!Array.isArray(rows)||rows.length<minRows||rows.length>maxRows)throw Error('Inventory size outside allowed limits.');
    const skus=new Set();
    for(const row of rows){
      if(typeof row?.sku!=='string'||!row.sku.trim()||row.sku.length>128||skus.has(row.sku)||
        !Number.isSafeInteger(row.onHand)||row.onHand<0||
        !Number.isSafeInteger(row.weeklyDemand)||row.weeklyDemand<0)throw Error('Invalid inventory snapshot.');
      skus.add(row.sku);
      if(row.onHand<row.weeklyDemand)atRisk++;
      if(row.onHand===0)out++;
    }
    total+=rows.length;
  }
  const band=count=>count*10<total?'low':count*10<total*3?'moderate':'high';
  const values={stockoutRisk:band(atRisk),inventoryHealth:band(out)};
  return Object.fromEntries(allowed.map(name=>[name,values[name]]));
}

export async function installConfidentialResults(app,{db,storage,authenticated,env,approvedHost,protectedRuntime,attestationClient}){
  const enabled=Boolean(env.ENABLE_CONFIDENTIAL_RESULTS==='true'&&approvedHost&&protectedRuntime&&attestationClient);
  app.get(base+'/status',(_req,res)=>res.json({enabled,minRows,maxRows,recipe:'inventory-risk-v1'}));
  if(!enabled)return;
  await db.query(`CREATE TABLE IF NOT EXISTS confidential_results (
    id TEXT PRIMARY KEY,buyer TEXT NOT NULL,title TEXT NOT NULL,interval_ms BIGINT NOT NULL,
    expires BIGINT NOT NULL,next_run BIGINT NOT NULL,revision INTEGER NOT NULL,
    active INTEGER NOT NULL,lease TEXT NOT NULL,lease_until BIGINT NOT NULL)`);
  await db.query(`CREATE TABLE IF NOT EXISTS confidential_result_grants (
    plan TEXT NOT NULL,supplier TEXT NOT NULL,version TEXT,commitment TEXT,fields TEXT,
    PRIMARY KEY(plan,supplier))`);
  await db.query(`CREATE TABLE IF NOT EXISTS confidential_result_runs (
    plan TEXT NOT NULL,slot BIGINT NOT NULL,revision INTEGER NOT NULL,document TEXT NOT NULL,PRIMARY KEY(plan,slot))`);

  const plan=(client,key)=>client.one('SELECT * FROM confidential_results WHERE id=?',[key]);
  const lock=(client,key)=>client.one('UPDATE confidential_results SET revision=revision WHERE id=? RETURNING *',[key]);
  const grants=async(client,key)=>(await client.query(
    'SELECT * FROM confidential_result_grants WHERE plan=? ORDER BY supplier',[key])).rows;
  const snapshot=(client,key,owner)=>client.one(`SELECT d.commitment FROM datasets d
    WHERE d.id=? AND d.owner=? AND d.state='draft' AND ${unpaused}
    AND NOT EXISTS (SELECT 1 FROM data_recalls r WHERE r.dataset=d.id)`,[key,owner]);
  const noStore=(_req,res,next)=>{res.set('Cache-Control','no-store');next();};
  const privateRoute=[authenticated,noStore];

  app.post(base,...privateRoute,async(req,res)=>{
    const {title,suppliers,cadence,expires}=create.parse(req.body);
    const now=Date.now(), interval=(cadence==='daily'?24:168)*hour;
    if(suppliers.includes(req.wallet)||expires<now+interval||expires>now+365*24*hour){
      return res.status(422).json({error:'Use distinct supplier wallets and an expiry between one cadence and one year.'});
    }
    const key=randomUUID();
    await db.transaction(async tx=>{
      await tx.query('INSERT INTO confidential_results VALUES (?,?,?,?,?,?,0,1,?,0)',
        [key,req.wallet,title,interval,expires,now,'']);
      for(const supplier of suppliers)await tx.query('INSERT INTO confidential_result_grants (plan,supplier) VALUES (?,?)',[key,supplier]);
    });
    res.status(201).json({id:key});
  });

  app.get(base,...privateRoute,async(req,res)=>{
    const {rows}=await db.query(`SELECT p.id,p.title,p.buyer,p.expires,p.interval_ms,p.active,g.version,g.fields
      FROM confidential_results p LEFT JOIN confidential_result_grants g ON g.plan=p.id AND g.supplier=?
      WHERE p.buyer=? OR g.supplier IS NOT NULL ORDER BY p.expires DESC LIMIT 100`,[req.wallet,req.wallet]);
    res.json({plans:rows.map(({interval_ms,...row})=>({...row,cadence:Number(interval_ms)===24*hour?'daily':'weekly',
      fields:row.fields?JSON.parse(row.fields):[]}))});
  });

  app.put(base+'/:id/grant',...privateRoute,async(req,res)=>{
    const key=id.parse(req.params.id),{version,fields:allowed}=grant.parse(req.body);
    const saved=await db.transaction(async tx=>{
      const p=await lock(tx,key);
      if(!p?.active||Number(p.expires)<=Date.now()||
        !await tx.one('SELECT supplier FROM confidential_result_grants WHERE plan=? AND supplier=?',[key,req.wallet]))return false;
      const source=await snapshot(tx,version,req.wallet);
      if(!source)return false;
      await tx.query('UPDATE confidential_result_grants SET version=?,commitment=?,fields=? WHERE plan=? AND supplier=?',
        [version,source.commitment,JSON.stringify(allowed.sort()),key,req.wallet]);
      await tx.query('UPDATE confidential_results SET revision=revision+1 WHERE id=?',[key]);
      return true;
    });
    if(!saved)return res.status(409).json({error:'An active invitation and an eligible snapshot you own are required.'});
    res.sendStatus(204);
  });

  app.delete(base+'/:id/grant',...privateRoute,async(req,res)=>{
    const key=id.parse(req.params.id);
    const removed=await db.transaction(async tx=>{
      if(!await lock(tx,key))return false;
      const g=await tx.one(`UPDATE confidential_result_grants SET version=NULL,commitment=NULL,fields=NULL
        WHERE plan=? AND supplier=? RETURNING supplier`,[key,req.wallet]);
      if(!g)return false;
      await tx.query('UPDATE confidential_results SET revision=revision+1 WHERE id=?',[key]);
      return true;
    });
    res.sendStatus(removed?204:404);
  });

  app.delete(base+'/:id',...privateRoute,async(req,res)=>{
    const p=await db.one('UPDATE confidential_results SET active=0 WHERE id=? AND buyer=? RETURNING id',
      [id.parse(req.params.id),req.wallet]);
    res.sendStatus(p?204:404);
  });

  const lockSources=async(client,inputs)=>{
    for(const version of inputs.map(input=>input.version).filter(Boolean).sort()){
      await client.one('UPDATE datasets SET state=state WHERE id=? RETURNING id',[version]);
    }
  };
  const sourcesValid=async(client,inputs)=>{
    for(const input of inputs){
      if(!input.version||(await snapshot(client,input.version,input.supplier))?.commitment!==input.commitment)return false;
    }
    return true;
  };

  app.get(base+'/:id/latest',...privateRoute,async(req,res)=>{
    const key=id.parse(req.params.id);
    const result=await db.transaction(async tx=>{
      const p=await lock(tx,key);
      if(!p?.active||p.buyer!==req.wallet)return null;
      const inputs=await grants(tx,key);
      await lockSources(tx,inputs);
      if(Number(p.expires)<=Date.now()||!await sourcesValid(tx,inputs))return null;
      return tx.one(`SELECT document FROM confidential_result_runs WHERE plan=? AND revision=?
        ORDER BY slot DESC LIMIT 1`,[key,p.revision]);
    });
    if(!result)return res.sendStatus(404);
    res.json(JSON.parse(result.document));
  });

  async function run(candidate){
    const key=candidate.id, lease=randomUUID(),now=Date.now();
    const p=await db.one(`UPDATE confidential_results SET lease=?,lease_until=?
      WHERE id=? AND active=1 AND expires>? AND next_run<=? AND lease_until<=? RETURNING *`,[lease,now+5*60000,key,now,now,now]);
    if(!p)return;
    try{
      const inputs=await grants(db,key);
      if(!await sourcesValid(db,inputs))return;
      const allowed=['stockoutRisk','inventoryHealth'].filter(name=>inputs.every(g=>JSON.parse(g.fields).includes(name)));
      if(!allowed.length)return;
      const contents=[];
      for(const input of inputs){
        const object=await storage.get(input.version);
        if(object?.owner!==input.supplier||typeof object.content!=='string'||!object.salt||hash(object.salt+'\n'+object.content)!==input.commitment)return;
        contents.push(object.content);
      }
      const result=inventoryBands(contents,allowed);
      const slot=Number(p.next_run),interval=Number(p.interval_ms);
      const report={format:'dataloom-confidential-result-v1',recipe:'inventory-risk-v1',plan:key,
        version:randomUUID(),slot:new Date(slot).toISOString(),computedAt:new Date().toISOString(),
        snapshots:inputs.map(g=>g.commitment),
        approvalDigest:hash(JSON.stringify({buyer:p.buyer,expires:Number(p.expires),interval,inputs})),result};
      const reportData=hash(JSON.stringify(report));
      const quote=await attestationClient.getQuote(Buffer.from(reportData,'hex'));
      if(!quote?.quote)return;
      await db.transaction(async tx=>{
        const current=await lock(tx,key);
        if(!current?.active||current.lease!==lease||current.revision!==p.revision)return;
        await lockSources(tx,inputs);
        if(Number(current.expires)<=Date.now()||!await sourcesValid(tx,inputs))return;
        await tx.query('INSERT INTO confidential_result_runs VALUES (?,?,?,?)',[key,slot,p.revision,
          JSON.stringify({report,attestation:{reportData,quote:quote.quote}})]);
        const next=slot+(Math.floor((Date.now()-slot)/interval)+1)*interval;
        await tx.query('UPDATE confidential_results SET next_run=?,lease_until=0,lease=? WHERE id=?',[next,'',key]);
      });
    }finally{
      await db.query('UPDATE confidential_results SET lease=?,lease_until=? WHERE id=? AND lease=?',
        ['',Date.now()+5*60000,key,lease]);
    }
  }

  let ticking=false;
  async function tick(){
    if(ticking)return;
    ticking=true;
    try{
      const now=Date.now();
      const {rows}=await db.query(`SELECT id FROM confidential_results WHERE active=1 AND expires>?
        AND next_run<=? AND lease_until<=? ORDER BY lease_until,next_run LIMIT 10`,[now,now,now]);
      for(const row of rows)await run(row).catch(()=>console.warn('Confidential result run deferred.'));
    }catch{
      console.warn('Confidential results scheduler unavailable.');
    }finally{
      ticking=false;
    }
  }
  const timer=setInterval(tick,15000);
  timer.unref();
  app.once('loom-close',()=>clearInterval(timer));
  void tick();
  return tick;
}
